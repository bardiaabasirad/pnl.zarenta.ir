import {Injectable, inject, OnDestroy} from '@angular/core';
import {HttpClient, HttpHeaders} from '@angular/common/http';
import {BehaviorSubject, Observable, Subject, firstValueFrom} from 'rxjs';
import Echo from 'laravel-echo';
import Pusher from 'pusher-js';
import {environment} from '../../environments/environment';
import {AuthService} from './auth.service';

const TOKEN_KEY = 'pnl_live_chat_token';
const SOURCE = 'pnl';

export interface LiveChatOperator {
  id: number;
  full_name: string;
  avatar: string | null;
}

export interface LiveChatMessage {
  id: number;
  type: 'text' | 'image' | 'system';
  body: string | null;
  image_path: string | null;
  sender_type: string;
  sender_id: number | null;
  sender_name: string;
  sender_avatar: string | null;
  read_at: string | null;
  created_at: string;
}

export interface LiveChatConversation {
  id: number;
  code: string;
  source: string;
  status: string;
  unread_visitor_count: number;
  messages?: LiveChatMessage[];
  assigned_admin?: {id: number; full_name: string; avatar: string | null} | null;
  visitor?: {name: string; phone: string | null} | null;
  last_message?: LiveChatMessage | null;
}

@Injectable({providedIn: 'root'})
export class LiveChatService implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly base = `${environment.apiUrl}/v1/live-chat`;

  private echo: Echo<any> | null = null;
  private conversationUnsub: (() => void) | null = null;
  private operatorsUnsub: (() => void) | null = null;
  private operatorsPollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly onSocketConnected = (): void => {
    void this.refreshOperators();
  };

  readonly operators$ = new BehaviorSubject<LiveChatOperator[]>([]);
  readonly conversation$ = new BehaviorSubject<LiveChatConversation | null>(null);
  readonly messages$ = new BehaviorSubject<LiveChatMessage[]>([]);
  readonly unread$ = new BehaviorSubject<number>(0);
  readonly open$ = new BehaviorSubject<boolean>(false);

  private destroy$ = new Subject<void>();

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
    this.teardownRealtime();
  }

  getToken(): string | null {
    return localStorage.getItem(TOKEN_KEY);
  }

  setToken(token: string): void {
    localStorage.setItem(TOKEN_KEY, token);
  }

  imageSrc(path: string | null | undefined, w = 80, h = 80): string {
    if (!path) return '';
    return `${environment.apiUrl}/v1/images/${path}?w=${w}&h=${h}`;
  }

  async ensureSession(profile?: {name?: string; phone?: string}): Promise<string> {
    const existing = this.getToken();
    const body: any = {source: SOURCE, token: existing || undefined, ...profile};
    const res: any = await firstValueFrom(this.http.post(`${this.base}/session`, body));
    const token = res?.data?.token as string;
    if (token) this.setToken(token);
    return token;
  }

  loadOperators(): Observable<any> {
    return this.http.get(`${this.base}/operators`);
  }

  async refreshOperators(): Promise<void> {
    const res: any = await firstValueFrom(this.loadOperators());
    this.operators$.next(res?.data ?? []);
  }

  private headers(): HttpHeaders {
    let headers = new HttpHeaders({
      Accept: 'application/json',
      'X-Live-Chat-Token': this.getToken() || '',
    });
    const authToken = this.auth.getToken?.();
    if (authToken) {
      headers = headers.set('Authorization', `Bearer ${authToken}`);
    }
    return headers;
  }

  async openConversation(profile?: {name?: string; phone?: string}): Promise<LiveChatConversation> {
    await this.ensureSession(profile);
    const body: any = {source: SOURCE, ...profile};
    const res: any = await firstValueFrom(
      this.http.post(`${this.base}/conversation`, body, {headers: this.headers()})
    );
    const conversation = res.data as LiveChatConversation;
    this.conversation$.next(conversation);
    this.messages$.next(conversation.messages ?? []);
    this.unread$.next(0);
    try {
      this.subscribeConversation(conversation.id);
    } catch {
      // Realtime optional; conversation itself already started.
    }
    return conversation;
  }

  async sendMessage(body?: string, image?: File | null): Promise<LiveChatMessage> {
    const conversation = this.conversation$.value;
    if (!conversation) throw new Error('No conversation');

    const form = new FormData();
    if (body) form.append('body', body);
    if (image) form.append('image', image);

    const res: any = await firstValueFrom(
      this.http.post(`${this.base}/conversation/${conversation.id}/messages`, form, {
        headers: this.headers(),
      })
    );

    const message = res.data as LiveChatMessage;
    this.appendMessage(message);
    return message;
  }

  async closeConversation(): Promise<void> {
    const conversation = this.conversation$.value;
    if (!conversation) return;
    await firstValueFrom(
      this.http.post(`${this.base}/conversation/${conversation.id}/close`, {}, {headers: this.headers()})
    );
    this.conversation$.next({...conversation, status: 'closed'});
  }

  startOperatorsRealtime(): void {
    this.ensureEcho();
    if (!this.echo || this.operatorsUnsub) return;

    const channel = this.echo.channel('live-chat.operators');
    const applyOperators = (payload: any) => {
      const ops = payload?.operators ?? payload?.data?.operators ?? [];
      this.operators$.next(Array.isArray(ops) ? ops : []);
    };

    channel.listen('.operators.updated', applyOperators);
    channel.listen('operators.updated', applyOperators);

    try {
      this.echo.connector?.pusher?.connection?.bind('connected', this.onSocketConnected);
    } catch { /* ignore */ }

    // Fallback when websocket event is missed (tab background, reconnect lag).
    this.operatorsPollTimer = setInterval(() => {
      void this.refreshOperators();
    }, 12000);

    this.operatorsUnsub = () => {
      try {
        channel.stopListening('.operators.updated');
        channel.stopListening('operators.updated');
        this.echo?.connector?.pusher?.connection?.unbind('connected', this.onSocketConnected);
        this.echo?.leave('live-chat.operators');
      } catch { /* ignore */ }
      if (this.operatorsPollTimer) {
        clearInterval(this.operatorsPollTimer);
        this.operatorsPollTimer = null;
      }
    };
  }

  private subscribeConversation(id: number): void {
    this.ensureEcho(true);
    this.conversationUnsub?.();
    if (!this.echo) return;

    const channelName = `live-chat.${id}`;
    const channel = this.echo.private(channelName);

    const onMessage = (payload: any) => {
      if (payload?.message) this.appendMessage(payload.message);
      if (payload?.conversation) {
        this.conversation$.next({
          ...this.conversation$.value!,
          ...payload.conversation,
          messages: this.messages$.value,
        });
        if (!this.open$.value) {
          const unread = payload.conversation.unread_visitor_count ?? this.unread$.value + 1;
          this.unread$.next(unread);
        }
      }
    };

    const onUpdated = (payload: any) => {
      if (payload?.conversation) {
        this.conversation$.next({
          ...this.conversation$.value!,
          ...payload.conversation,
          messages: this.messages$.value,
        });
      }
    };

    channel.listen('.message.created', onMessage);
    channel.listen('.conversation.updated', onUpdated);

    this.conversationUnsub = () => {
      try {
        channel.stopListening('.message.created');
        channel.stopListening('.conversation.updated');
        this.echo?.leave(channelName);
      } catch { /* ignore */ }
    };
  }

  private appendMessage(message: LiveChatMessage): void {
    const current = this.messages$.value;
    if (current.some((m) => m.id === message.id)) return;
    this.messages$.next([...current, message]);
  }

  private ensureEcho(withAuth = false): void {
    (window as any).Pusher = Pusher;

    if (this.echo && withAuth) {
      const token = this.getToken();
      (this.echo as any).options.auth = {
        headers: {
          Accept: 'application/json',
          'X-Live-Chat-Token': token || '',
        },
      };
      (this.echo as any).connector.pusher.config.auth = {
        headers: {
          Accept: 'application/json',
          'X-Live-Chat-Token': token || '',
        },
      };
      return;
    }

    if (this.echo) return;

    const token = this.getToken();
    this.echo = new Echo({
      broadcaster: 'reverb',
      key: environment.reverb.key,
      wsHost: environment.reverb.wsHost,
      wsPort: environment.reverb.wsPort,
      forceTLS: environment.reverb.forceTLS,
      enabledTransports: ['ws', 'wss'],
      auth: {
        headers: {
          Accept: 'application/json',
          'X-Live-Chat-Token': token || '',
        },
      },
      authEndpoint: `${this.base}/broadcasting/auth`,
      disableStats: true,
      autoReconnect: true,
    });
  }

  private teardownRealtime(): void {
    this.conversationUnsub?.();
    this.operatorsUnsub?.();
    this.conversationUnsub = null;
    this.operatorsUnsub = null;
    try {
      this.echo?.disconnect();
    } catch { /* ignore */ }
    this.echo = null;
  }
}
