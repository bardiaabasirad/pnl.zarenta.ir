import {
  Component,
  ElementRef,
  HostListener,
  Injector,
  OnDestroy,
  OnInit,
  afterNextRender,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import {CommonModule} from '@angular/common';
import {FormsModule} from '@angular/forms';
import {NgxMaskDirective, provideNgxMask} from 'ngx-mask';
import {initTooltips} from 'flowbite';
import {Subscription} from 'rxjs';
import {
  LiveChatConversation,
  LiveChatMessage,
  LiveChatOperator,
  LiveChatService,
} from '../../services/live-chat.service';
import {convertToEnglishNumbersUtil} from '../../utils/convert-to-english-numbers.util';
import {StorageService} from '../../services/storage.service';

const LAUNCHER_SIZE = 52;
const LAUNCHER_MARGIN = 12;
const DEFAULT_LAUNCHER_LEFT = 20;
const DEFAULT_LAUNCHER_BOTTOM = 88;
const LAUNCHER_LEFT_KEY = 'live-chat-launcher-left';
const LAUNCHER_BOTTOM_KEY = 'live-chat-launcher-bottom';

@Component({
  selector: 'app-live-chat-widget',
  standalone: true,
  imports: [CommonModule, FormsModule, NgxMaskDirective],
  providers: [provideNgxMask()],
  templateUrl: './live-chat-widget.component.html',
})
export class LiveChatWidgetComponent implements OnInit, OnDestroy {
  private readonly liveChat = inject(LiveChatService);
  private readonly injector = inject(Injector);
  private readonly messagesEl = viewChild<ElementRef<HTMLDivElement>>('messagesScroll');
  private readonly launcherBtn = viewChild<ElementRef<HTMLButtonElement>>('launcherBtn');
  /** فقط ارقام فارسی/عربی → انگلیسی؛ بقیه کاراکترها را برای ngx-mask نگه می‌دارد. */
  readonly p2e = (value: unknown): string => {
    const map: Record<string, string> = {
      '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
      '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
      '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
      '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
    };
    return String(value ?? '').replace(/[۰-۹٠-٩]/g, (ch) => map[ch] ?? ch);
  };

  open = signal(false);
  booting = signal(false);
  starting = signal(false);
  sending = signal(false);
  needProfile = signal(false);
  profileError = signal('');
  draft = '';
  profileName = '';
  profilePhone = '';
  imagePreview: string | null = null;
  imageFile: File | null = null;

  operators = signal<LiveChatOperator[]>([]);
  messages = signal<LiveChatMessage[]>([]);
  conversation = signal<LiveChatConversation | null>(null);
  unread = signal(0);
  private readonly brokenOperatorAvatars = signal<ReadonlySet<number>>(new Set());

  /** Below Tailwind `lg` — circle launcher + free drag. */
  isCompact = signal(false);
  launcherLeft = signal(DEFAULT_LAUNCHER_LEFT);
  launcherBottom = signal(DEFAULT_LAUNCHER_BOTTOM);
  isLauncherDragging = signal(false);

  private subs: Subscription[] = [];
  private mediaQuery: MediaQueryList | null = null;
  private mediaHandler: (() => void) | null = null;
  private dragStartClientX = 0;
  private dragStartClientY = 0;
  private dragOriginLeft = 0;
  private dragOriginBottom = 0;
  private launcherDidDrag = false;
  private launcherSuppressClick = false;
  private readonly dragThresholdPx = 8;
  private bodyScrollLocked = false;
  private savedScrollY = 0;

  ngOnInit(): void {
    this.subs.push(
      this.liveChat.operators$.subscribe((ops) => {
        this.operators.set(ops);
        this.refreshOperatorTooltips();
      }),
      this.liveChat.messages$.subscribe((msgs) => {
        this.messages.set(msgs);
        this.scrollToBottom();
      }),
      this.liveChat.conversation$.subscribe((c) => this.conversation.set(c)),
      this.liveChat.unread$.subscribe((n) => this.unread.set(n)),
      this.liveChat.open$.subscribe((v) => {
        this.open.set(v);
        this.syncBodyScrollLock();
        if (v) {
          void this.liveChat.refreshOperators();
          this.scrollToBottom();
          this.refreshOperatorTooltips();
        }
      }),
    );

    this.setupCompactMode();
    this.restoreLauncherPosition();

    void this.liveChat.refreshOperators();
    this.liveChat.startOperatorsRealtime();
  }

  ngOnDestroy(): void {
    this.subs.forEach((s) => s.unsubscribe());
    if (this.mediaQuery && this.mediaHandler) {
      this.mediaQuery.removeEventListener('change', this.mediaHandler);
    }
    this.unlockBodyScroll();
  }

  @HostListener('window:resize')
  onWindowResize(): void {
    if (this.isCompact()) {
      this.clampLauncherPosition();
    }
    this.syncBodyScrollLock();
  }

  async onLauncherClick(event: MouseEvent): Promise<void> {
    if (this.launcherSuppressClick) {
      event.preventDefault();
      event.stopPropagation();
      this.launcherSuppressClick = false;
      return;
    }
    await this.toggle();
  }

  onLauncherPointerDown(event: PointerEvent): void {
    if (!this.isCompact() || event.button !== 0) {
      return;
    }

    this.isLauncherDragging.set(true);
    this.launcherDidDrag = false;
    this.launcherSuppressClick = false;
    this.dragStartClientX = event.clientX;
    this.dragStartClientY = event.clientY;
    this.dragOriginLeft = this.launcherLeft();
    this.dragOriginBottom = this.launcherBottom();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  onLauncherPointerMove(event: PointerEvent): void {
    if (!this.isLauncherDragging() || !this.isCompact()) {
      return;
    }

    const deltaX = event.clientX - this.dragStartClientX;
    const deltaY = event.clientY - this.dragStartClientY;

    if (!this.launcherDidDrag) {
      if (Math.abs(deltaX) < this.dragThresholdPx && Math.abs(deltaY) < this.dragThresholdPx) {
        return;
      }
      this.launcherDidDrag = true;
      this.launcherSuppressClick = true;
    }

    event.preventDefault();
    // Moving up decreases bottom.
    this.setLauncherPosition(
      this.dragOriginLeft + deltaX,
      this.dragOriginBottom - deltaY
    );
  }

  onLauncherPointerUp(event: PointerEvent): void {
    if (!this.isLauncherDragging()) {
      return;
    }

    this.isLauncherDragging.set(false);
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    } catch {
      // already released
    }

    if (this.launcherDidDrag) {
      this.persistLauncherPosition();
    }
  }

  onLauncherPointerCancel(): void {
    if (!this.isLauncherDragging()) {
      return;
    }
    this.isLauncherDragging.set(false);
    this.clampLauncherPosition();
    this.persistLauncherPosition();
  }

  async toggle(): Promise<void> {
    if (this.open()) {
      this.closePanel();
      return;
    }
    await this.openPanel();
  }

  closePanel(): void {
    this.liveChat.open$.next(false);
  }

  async openPanel(): Promise<void> {
    this.liveChat.open$.next(true);
    this.liveChat.unread$.next(0);
    this.profileError.set('');

    if (this.conversation()?.status === 'open' || this.conversation()?.status === 'pending') {
      this.needProfile.set(false);
      return;
    }

    this.booting.set(true);
    try {
      await this.liveChat.ensureSession();
      this.needProfile.set(true);
    } catch {
      this.needProfile.set(true);
      this.profileError.set('اتصال برقرار نشد. دوباره تلاش کنید.');
    } finally {
      this.booting.set(false);
    }
  }

  async startChat(): Promise<void> {
    if (this.starting()) return;

    const name = this.profileName.trim();
    const phone = this.normalizePhone(this.profilePhone);

    if (!name) {
      this.profileError.set('وارد کردن نام الزامی است.');
      return;
    }
    if (!phone || phone.length < 11) {
      this.profileError.set('شماره موبایل را کامل وارد کنید.');
      return;
    }
    if (!/^09\d{9}$/.test(phone)) {
      this.profileError.set('شماره موبایل معتبر نیست.');
      return;
    }

    this.profileError.set('');
    this.starting.set(true);

    try {
      await this.liveChat.openConversation({name, phone});
      this.profilePhone = phone;
      this.needProfile.set(false);
    } catch (err: any) {
      const apiMessage =
        err?.error?.message ||
        err?.error?.errors?.phone?.[0] ||
        err?.error?.errors?.name?.[0] ||
        'شروع گفتگو ناموفق بود. دوباره تلاش کنید.';
      this.profileError.set(apiMessage);
      this.needProfile.set(true);
    } finally {
      this.starting.set(false);
    }
  }

  onPickImage(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      input.value = '';
      return;
    }
    this.imageFile = file;
    this.imagePreview = URL.createObjectURL(file);
    input.value = '';
  }

  clearImage(): void {
    if (this.imagePreview) URL.revokeObjectURL(this.imagePreview);
    this.imagePreview = null;
    this.imageFile = null;
  }

  async send(): Promise<void> {
    const text = this.draft.trim();
    if ((!text && !this.imageFile) || this.sending()) return;
    if (this.conversation()?.status === 'closed') return;

    this.sending.set(true);
    try {
      await this.liveChat.sendMessage(text || undefined, this.imageFile);
      this.draft = '';
      this.clearImage();
    } finally {
      this.sending.set(false);
    }
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void this.send();
    }
  }

  operatorAvatarSrc(op: LiveChatOperator): string | null {
    if (this.brokenOperatorAvatars().has(op.id)) {
      return null;
    }
    const src = this.liveChat.imageSrc(op.avatar, 64);
    return src || null;
  }

  onOperatorAvatarError(operatorId: number): void {
    this.brokenOperatorAvatars.update((ids) => new Set(ids).add(operatorId));
  }

  private refreshOperatorTooltips(): void {
    afterNextRender(() => {
      try {
        initTooltips();
      } catch {
        // Flowbite may not be ready yet.
      }
    }, {injector: this.injector});
  }

  messageImage(path: string | null): string {
    return this.liveChat.imageSrc(path, 800);
  }

  linkify(text: string | null): string {
    if (!text) return '';
    const escaped = text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return escaped.replace(
      /(https?:\/\/[^\s<]+)/g,
      '<a href="$1" target="_blank" rel="noopener noreferrer" class="underline text-teal-700 dark:text-teal-300 break-all">$1</a>'
    );
  }

  isMine(msg: LiveChatMessage): boolean {
    return msg.sender_type === 'live_chat_visitor' || msg.sender_type === 'user' || msg.sender_type === 'metal_trader';
  }

  /** Accepts 0938..., 938..., +98938..., 98938... → 09XXXXXXXXX */
  private normalizePhone(value: string): string {
    let phone = convertToEnglishNumbersUtil(String(value ?? '')).replace(/\D/g, '');
    if (phone.startsWith('98') && phone.length === 12) {
      phone = '0' + phone.slice(2);
    }
    if (phone.length === 10 && phone.startsWith('9')) {
      phone = '0' + phone;
    }
    return phone;
  }

  private scrollToBottom(): void {
    queueMicrotask(() => {
      requestAnimationFrame(() => {
        const el = this.messagesEl()?.nativeElement;
        if (!el) return;
        el.scrollTop = el.scrollHeight;
      });
    });
  }

  private syncBodyScrollLock(): void {
    if (this.open() && this.isCompact()) {
      this.lockBodyScroll();
    } else {
      this.unlockBodyScroll();
    }
  }

  private lockBodyScroll(): void {
    if (typeof document === 'undefined' || this.bodyScrollLocked) {
      return;
    }
    this.savedScrollY = window.scrollY;
    const body = document.body;
    body.style.overflow = 'hidden';
    body.style.position = 'fixed';
    body.style.top = `-${this.savedScrollY}px`;
    body.style.left = '0';
    body.style.right = '0';
    body.style.width = '100%';
    this.bodyScrollLocked = true;
  }

  private unlockBodyScroll(): void {
    if (typeof document === 'undefined' || !this.bodyScrollLocked) {
      return;
    }
    const body = document.body;
    body.style.overflow = '';
    body.style.position = '';
    body.style.top = '';
    body.style.left = '';
    body.style.right = '';
    body.style.width = '';
    window.scrollTo(0, this.savedScrollY);
    this.bodyScrollLocked = false;
  }

  private setupCompactMode(): void {
    if (typeof window === 'undefined') {
      return;
    }
    this.mediaQuery = window.matchMedia('(max-width: 1023px)');
    this.mediaHandler = () => {
      this.isCompact.set(this.mediaQuery!.matches);
      if (this.isCompact()) {
        this.clampLauncherPosition();
      }
      this.syncBodyScrollLock();
    };
    this.mediaHandler();
    this.mediaQuery.addEventListener('change', this.mediaHandler);
  }

  private restoreLauncherPosition(): void {
    const leftRaw = StorageService.get(LAUNCHER_LEFT_KEY);
    const bottomRaw = StorageService.get(LAUNCHER_BOTTOM_KEY);
    const left = leftRaw != null ? Number(leftRaw) : DEFAULT_LAUNCHER_LEFT;
    const bottom = bottomRaw != null ? Number(bottomRaw) : DEFAULT_LAUNCHER_BOTTOM;
    this.launcherLeft.set(Number.isFinite(left) ? left : DEFAULT_LAUNCHER_LEFT);
    this.launcherBottom.set(Number.isFinite(bottom) ? bottom : DEFAULT_LAUNCHER_BOTTOM);
    this.clampLauncherPosition();
  }

  private setLauncherPosition(left: number, bottom: number): void {
    const clamped = this.clampCoords(left, bottom);
    this.launcherLeft.set(clamped.left);
    this.launcherBottom.set(clamped.bottom);
  }

  private clampLauncherPosition(): void {
    this.setLauncherPosition(this.launcherLeft(), this.launcherBottom());
  }

  private clampCoords(left: number, bottom: number): {left: number; bottom: number} {
    if (typeof window === 'undefined') {
      return {left, bottom};
    }

    // Prefer layout viewport (excludes scrollbar). In RTL pages, innerWidth can
    // overshoot the visible edge by a few pixels and let the FAB slip past.
    const viewportWidth =
      window.visualViewport?.width ??
      document.documentElement.clientWidth ??
      window.innerWidth;
    const viewportHeight =
      window.visualViewport?.height ??
      document.documentElement.clientHeight ??
      window.innerHeight;

    const rect = this.launcherBtn()?.nativeElement.getBoundingClientRect();
    const sizeW = Math.max(LAUNCHER_SIZE, Math.round(rect?.width || LAUNCHER_SIZE));
    const sizeH = Math.max(LAUNCHER_SIZE, Math.round(rect?.height || LAUNCHER_SIZE));

    const maxLeft = Math.max(LAUNCHER_MARGIN, Math.floor(viewportWidth - sizeW - LAUNCHER_MARGIN));
    const maxBottom = Math.max(LAUNCHER_MARGIN, Math.floor(viewportHeight - sizeH - LAUNCHER_MARGIN));
    return {
      left: Math.min(maxLeft, Math.max(LAUNCHER_MARGIN, left)),
      bottom: Math.min(maxBottom, Math.max(LAUNCHER_MARGIN, bottom)),
    };
  }

  private persistLauncherPosition(): void {
    StorageService.set(LAUNCHER_LEFT_KEY, String(this.launcherLeft()));
    StorageService.set(LAUNCHER_BOTTOM_KEY, String(this.launcherBottom()));
  }
}
