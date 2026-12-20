import Peer, { DataConnection } from 'peerjs';
import { PieceColor, Move } from '../engine/chess.ts';
import { ArenaId } from '../audio/soundEngine.ts';
import { contrastFor } from '../render/pieceMaterials.ts';

export type MultiplayerRole = 'host' | 'guest';

export interface RemoteMovePayload {
  from: number;
  to: number;
  promotion?: string;
  san?: string;
  fen?: string;
}

export interface RoomStatePayload {
  fen: string;
  activeTurn: PieceColor;
  hostColor: PieceColor;
  guestColor: PieceColor;
  hostName: string;
  guestName: string;
  arena: ArenaId;
  whiteTime: number;
  blackTime: number;
}

export interface MultiplayerMessage {
  id: string;
  type:
    | 'JOIN'
    | 'JOIN_ACK'
    | 'STATE_SYNC'
    | 'MOVE'
    | 'DRAW_OFFER'
    | 'DRAW_ACCEPT'
    | 'DRAW_DECLINE'
    | 'RESIGN'
    | 'REMATCH'
    | 'ARENA_CHANGE'
    | 'PING'
    | 'LEAVE'
    | 'FULL';
  payload?: any;
  senderRole: MultiplayerRole;
  timestamp: number;
}

/** Piece materials agreed when the guest joins. `changed` is true when the guest's pick clashed with the host's and was swapped. */
export interface MaterialInfo {
  mine?: string;
  theirs?: string;
  changed?: boolean;
}

/** The guest may not use the host's piece material; this picks a clearly different one instead. */
export function contrastingMaterial(hostMaterial: string): string {
  return contrastFor(hostMaterial);
}

export interface MultiplayerCallbacks {
  onConnected?: (peerName: string, role: MultiplayerRole, assignedColor: PieceColor, materials?: MaterialInfo) => void;
  onDisconnected?: () => void;
  onMoveReceived?: (move: RemoteMovePayload) => void;
  onStateSync?: (state: RoomStatePayload) => void;
  onDrawOfferReceived?: () => void;
  onDrawAcceptReceived?: () => void;
  onDrawDeclineReceived?: () => void;
  onResignReceived?: (color: PieceColor) => void;
  onRematchReceived?: () => void;
  onArenaChangeReceived?: (arena: ArenaId) => void;
  onError?: (err: string) => void;
  /** The moves played so far: exchanged after a dropped connection so both boards catch up. */
  getMoves?: () => RemoteMovePayload[];
  /** The same opponent is back after a drop, with the moves on their board. */
  onReconnected?: (peerName: string, moves: RemoteMovePayload[]) => void;
  /** The opponent left on purpose. */
  onOpponentLeft?: () => void;
  /** The room already has two players. */
  onRoomFull?: () => void;
}

export type JoinResult = 'connected' | 'no-room' | 'unreachable' | 'cancelled';

/** STUN finds a direct route between the two phones. Networks that block direct routes also need a TURN relay (see README). */
function iceServers(): RTCIceServer[] {
  const list: RTCIceServer[] = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  const { VITE_TURN_URL, VITE_TURN_USERNAME, VITE_TURN_CREDENTIAL } = import.meta.env as Record<string, string | undefined>;
  if (VITE_TURN_URL) list.push({ urls: VITE_TURN_URL.split(','), username: VITE_TURN_USERNAME, credential: VITE_TURN_CREDENTIAL });
  return list;
}

const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export class OnlineMultiplayerManager {
  private peer: Peer | null = null;
  private connection: DataConnection | null = null;
  private broadcastChannel: BroadcastChannel | null = null;
  private processedMessageIds: Set<string> = new Set();

  public role: MultiplayerRole = 'host';
  public roomCode: string = '';
  public isConnected: boolean = false;
  public myColor: PieceColor = 'w';
  public opponentName: string = 'Friend';
  /** This player's piece material (sent to the other side on join). */
  public myMaterial: string | undefined;
  public callbacks: MultiplayerCallbacks = {};

  constructor(callbacks?: MultiplayerCallbacks) {
    if (callbacks) {
      this.callbacks = callbacks;
    }
  }

  // Generates formatted 6-char room code: e.g. "CW-8492"
  public static generateRoomCode(): string {
    const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    let code = 'CW-';
    for (let i = 0; i < 4; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return code;
  }

  private getSanitizedPeerId(roomCode: string): string {
    const clean = roomCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return `cw-room-${clean}`;
  }

  /** Changes whenever a room is opened, joined or left, so work started for an older room stops. */
  private session = 0;
  /** Identifies this guest, so the host can tell a returning opponent from a stranger. */
  private sid = '';
  private guestSid = '';
  private myName = '';
  /** The match has started at least once (a later connection is a reconnection). */
  private started = false;
  private joining = false;
  private lastSeen = 0;
  private lastBeat = 0;
  private beat: ReturnType<typeof setInterval> | null = null;

  private readonly wake = () => {
    if (document.visibilityState === 'visible') this.keepOnline();
  };

  /**
   * Phones cut the connection to the matchmaking server when the app goes to the background, for example while
   * the host pastes the room code into a chat. Coming back re-registers the same room.
   */
  private keepOnline() {
    const p = this.peer;
    if (!p) return;
    if (p.destroyed) {
      if (this.role === 'host') void this.openHostPeer(this.session).catch(() => undefined);
    } else if (p.disconnected) {
      try {
        p.reconnect();
      } catch { /* tried again on the next beat */ }
    }
  }

  private startBeat() {
    this.stopBeat();
    this.lastBeat = Date.now();
    this.beat = setInterval(() => {
      const now = Date.now();
      // The app was asleep: silence during that time says nothing about the opponent.
      if (now - this.lastBeat > 9000) this.lastSeen = now;
      this.lastBeat = now;
      this.keepOnline();
      if (!this.isConnected || !this.connection) return;
      this.broadcastMessage({ id: this.generateMsgId(), type: 'PING', senderRole: this.role, timestamp: now });
      if (now - this.lastSeen > 20000) this.dropped();
    }, 4000);
    document.addEventListener('visibilitychange', this.wake);
    window.addEventListener('online', this.wake);
  }

  private stopBeat() {
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
    document.removeEventListener('visibilitychange', this.wake);
    window.removeEventListener('online', this.wake);
  }

  /** The line to the opponent is gone. The host waits for them; the guest dials again until it works. */
  private dropped() {
    const was = this.isConnected;
    this.isConnected = false;
    const conn = this.connection;
    this.connection = null;
    try {
      conn?.close();
    } catch { /* already closed */ }
    if (was) this.callbacks.onDisconnected?.();
    if (this.role === 'guest' && this.started) void this.redial(this.session);
  }

  private async redial(session: number) {
    while (session === this.session && !this.isConnected) {
      if (!this.joining && document.visibilityState === 'visible') await this.dial(session);
      await pause(3000);
    }
  }

  // Host creates an online room. Rejects with type "unavailable-id" when the code is already in use.
  public async createRoom(
    roomCode: string,
    hostColorPref: 'w' | 'b' | 'random',
    hostName: string,
    hostMaterial?: string
  ): Promise<string> {
    this.disconnect();
    this.myMaterial = hostMaterial;
    this.role = 'host';
    this.roomCode = roomCode;
    this.myName = hostName;
    this.myColor = hostColorPref === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : hostColorPref;
    // Two tabs of the same browser talk directly.
    this.setupBroadcastChannel(roomCode, hostName);
    const id = await this.openHostPeer(this.session);
    this.startBeat();
    return id;
  }

  private openHostPeer(session: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const peer = new Peer(this.getSanitizedPeerId(this.roomCode), { debug: 0, config: { iceServers: iceServers() } });
      this.peer = peer;
      peer.on('open', id => resolve(id));
      peer.on('connection', conn => {
        if (session !== this.session) return conn.close();
        this.setupConnection(conn, this.myName);
      });
      peer.on('error', err => reject(err));
    });
  }

  // Guest joins an existing room by code
  public async joinRoom(roomCode: string, guestName: string, guestMaterial?: string): Promise<JoinResult> {
    this.disconnect();
    const session = this.session;
    this.myMaterial = guestMaterial;
    this.role = 'guest';
    this.roomCode = roomCode.trim().toUpperCase();
    this.myName = guestName;
    this.sid = this.generateMsgId();
    this.setupBroadcastChannel(this.roomCode, guestName);
    this.broadcastMessage(this.joinMessage());
    this.startBeat();

    let result: JoinResult = 'unreachable';
    for (let attempt = 0; attempt < 3; attempt++) {
      result = await this.dial(session);
      if (session !== this.session) return 'cancelled';
      if (this.isConnected || result === 'connected') return 'connected';
      if (result === 'no-room' && attempt === 1) break;
      // The host may be in another app for a moment, sending the code: give them time to come back.
      await pause(2500);
      if (session !== this.session) return 'cancelled';
      if (this.isConnected) return 'connected';
    }
    this.disconnect();
    return result;
  }

  private joinMessage(): MultiplayerMessage {
    return {
      id: this.generateMsgId(),
      type: 'JOIN',
      payload: { guestName: this.myName, guestMaterial: this.myMaterial, sid: this.sid, moves: this.callbacks.getMoves?.() ?? [] },
      senderRole: 'guest',
      timestamp: Date.now(),
    };
  }

  /** One attempt to reach the host. */
  private async dial(session: number): Promise<JoinResult> {
    this.joining = true;
    try {
      this.peer?.destroy();
      const peer = new Peer({ debug: 0, config: { iceServers: iceServers() } });
      this.peer = peer;
      return await new Promise<JoinResult>(resolve => {
        const timer = setTimeout(() => resolve('unreachable'), 14000);
        const done = (r: JoinResult) => {
          clearTimeout(timer);
          resolve(r);
        };
        peer.on('open', () => {
          if (this.connection || session !== this.session) return;
          const conn = peer.connect(this.getSanitizedPeerId(this.roomCode), { reliable: true });
          conn.on('open', () => {
            if (session !== this.session) return done('cancelled');
            this.connection = conn;
            this.setupConnection(conn, this.myName);
            this.sendMessage(this.joinMessage());
            done('connected');
          });
          conn.on('error', () => done('unreachable'));
        });
        peer.on('error', err => done(err.type === 'peer-unavailable' ? 'no-room' : 'unreachable'));
      });
    } catch {
      return 'unreachable';
    } finally {
      this.joining = false;
    }
  }

  private setupBroadcastChannel(roomCode: string, myName: string) {
    if (typeof BroadcastChannel === 'undefined') return;

    try {
      this.broadcastChannel = new BroadcastChannel(`chessworld_${roomCode}`);
      this.broadcastChannel.onmessage = (event) => {
        const msg = event.data as MultiplayerMessage;
        this.handleIncomingMessage(msg, myName);
      };
    } catch {
      // Ignored if unavailable
    }
  }

  private setupConnection(conn: DataConnection, myName: string) {
    conn.on('data', data => this.handleIncomingMessage(data as MultiplayerMessage, myName, conn));
    conn.on('close', () => {
      if (conn === this.connection) this.dropped();
    });
  }

  private handleIncomingMessage(msg: MultiplayerMessage, myName: string, conn?: DataConnection) {
    if (!msg || !msg.id || this.processedMessageIds.has(msg.id)) return;
    this.processedMessageIds.add(msg.id);

    // Prevent echoing own messages
    if (msg.senderRole === this.role) return;
    // Only the player in the room is heard; a newcomer may only ask to join.
    if (this.role === 'host' && conn && conn !== this.connection && msg.type !== 'JOIN') return;
    this.lastSeen = Date.now();

    switch (msg.type) {
      case 'JOIN': {
        if (this.role === 'host') {
          const sid: string = msg.payload?.sid || '';
          const back = this.started && sid === this.guestSid;
          if (this.started && !back) {
            void conn?.send({ id: this.generateMsgId(), type: 'FULL', senderRole: 'host', timestamp: Date.now() });
            return;
          }
          if (conn && conn !== this.connection) {
            const old = this.connection;
            this.connection = conn;
            old?.close();
          }
          this.guestSid = sid;
          this.isConnected = true;
          if (back) {
            const moves = this.callbacks.getMoves?.() ?? [];
            this.broadcastMessage({ id: this.generateMsgId(), type: 'JOIN_ACK', payload: { back: true, hostName: myName, moves }, senderRole: 'host', timestamp: Date.now() });
            this.callbacks.onReconnected?.(this.opponentName, msg.payload?.moves ?? []);
            return;
          }
          this.started = true;
          this.opponentName = msg.payload?.guestName || 'Player 2';
          const guestColor = this.myColor === 'w' ? 'b' : 'w';
          // The guest picks their own pieces, but not the host's.
          const asked: string | undefined = msg.payload?.guestMaterial;
          const clash = !!asked && !!this.myMaterial && asked === this.myMaterial;
          const guestMaterial = clash ? contrastingMaterial(this.myMaterial!) : asked;

          // Acknowledge join and assign colors
          this.broadcastMessage({
            id: this.generateMsgId(),
            type: 'JOIN_ACK',
            payload: {
              hostName: myName,
              hostColor: this.myColor,
              guestColor,
              hostMaterial: this.myMaterial,
              guestMaterial,
              materialChanged: clash,
            },
            senderRole: 'host',
            timestamp: Date.now(),
          });

          this.callbacks.onConnected?.(this.opponentName, 'host', this.myColor, { mine: this.myMaterial, theirs: guestMaterial });
        }
        break;
      }

      case 'JOIN_ACK': {
        if (this.role === 'guest') {
          this.isConnected = true;
          if (msg.payload?.back) {
            // (Two tabs of one browser hear the first answer twice; only a real return needs catching up.)
            if (this.started) this.callbacks.onReconnected?.(this.opponentName, msg.payload?.moves ?? []);
            return;
          }
          this.started = true;
          this.opponentName = msg.payload?.hostName || 'Host';
          this.myColor = msg.payload?.guestColor || 'b';
          if (msg.payload?.guestMaterial) this.myMaterial = msg.payload.guestMaterial;
          this.callbacks.onConnected?.(this.opponentName, 'guest', this.myColor, {
            mine: this.myMaterial,
            theirs: msg.payload?.hostMaterial,
            changed: !!msg.payload?.materialChanged,
          });
        }
        break;
      }

      case 'PING':
        break;

      case 'LEAVE': {
        this.disconnect();
        this.callbacks.onOpponentLeft?.();
        break;
      }

      case 'FULL': {
        this.disconnect();
        this.callbacks.onRoomFull?.();
        break;
      }

      case 'STATE_SYNC': {
        if (msg.payload) {
          this.callbacks.onStateSync?.(msg.payload);
        }
        break;
      }

      case 'MOVE': {
        if (msg.payload) {
          this.callbacks.onMoveReceived?.(msg.payload);
        }
        break;
      }

      case 'DRAW_OFFER': {
        this.callbacks.onDrawOfferReceived?.();
        break;
      }

      case 'DRAW_ACCEPT': {
        this.callbacks.onDrawAcceptReceived?.();
        break;
      }

      case 'DRAW_DECLINE': {
        this.callbacks.onDrawDeclineReceived?.();
        break;
      }

      case 'RESIGN': {
        this.callbacks.onResignReceived?.(msg.payload?.color);
        break;
      }

      case 'REMATCH': {
        this.callbacks.onRematchReceived?.();
        break;
      }

      case 'ARENA_CHANGE': {
        if (msg.payload?.arena) {
          this.callbacks.onArenaChangeReceived?.(msg.payload.arena);
        }
        break;
      }
    }
  }

  private generateMsgId(): string {
    return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  // Sends message across both WebRTC DataConnection and BroadcastChannel
  public broadcastMessage(msg: MultiplayerMessage) {
    this.processedMessageIds.add(msg.id);

    // 1. Send via WebRTC if open
    if (this.connection && this.connection.open) {
      try {
        this.connection.send(msg);
      } catch {
        // Fallback
      }
    }

    // 2. Send via BroadcastChannel
    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.postMessage(msg);
      } catch {
        // Fallback
      }
    }
  }

  public sendMessage(msg: MultiplayerMessage) {
    this.broadcastMessage(msg);
  }

  public sendMove(move: RemoteMovePayload) {
    this.broadcastMessage({
      id: this.generateMsgId(),
      type: 'MOVE',
      payload: move,
      senderRole: this.role,
      timestamp: Date.now(),
    });
  }

  public sendStateSync(state: RoomStatePayload) {
    this.broadcastMessage({
      id: this.generateMsgId(),
      type: 'STATE_SYNC',
      payload: state,
      senderRole: this.role,
      timestamp: Date.now(),
    });
  }

  public sendDrawOffer() {
    this.broadcastMessage({
      id: this.generateMsgId(),
      type: 'DRAW_OFFER',
      senderRole: this.role,
      timestamp: Date.now(),
    });
  }

  public sendDrawAccept() {
    this.broadcastMessage({
      id: this.generateMsgId(),
      type: 'DRAW_ACCEPT',
      senderRole: this.role,
      timestamp: Date.now(),
    });
  }

  public sendDrawDecline() {
    this.broadcastMessage({
      id: this.generateMsgId(),
      type: 'DRAW_DECLINE',
      senderRole: this.role,
      timestamp: Date.now(),
    });
  }

  public sendResign(color: PieceColor) {
    this.broadcastMessage({
      id: this.generateMsgId(),
      type: 'RESIGN',
      payload: { color },
      senderRole: this.role,
      timestamp: Date.now(),
    });
  }

  public sendRematch() {
    this.broadcastMessage({
      id: this.generateMsgId(),
      type: 'REMATCH',
      senderRole: this.role,
      timestamp: Date.now(),
    });
  }

  public sendArenaChange(arena: ArenaId) {
    this.broadcastMessage({
      id: this.generateMsgId(),
      type: 'ARENA_CHANGE',
      payload: { arena },
      senderRole: this.role,
      timestamp: Date.now(),
    });
  }

  /** Leave on purpose: tell the opponent first, so they are not left waiting for a reconnection. */
  public leave() {
    const { connection, peer } = this;
    if (!connection || !this.isConnected) return this.disconnect();
    this.broadcastMessage({ id: this.generateMsgId(), type: 'LEAVE', senderRole: this.role, timestamp: Date.now() });
    this.connection = null;
    this.peer = null;
    this.disconnect();
    setTimeout(() => {
      connection.close();
      peer?.destroy();
    }, 600);
  }

  public disconnect() {
    this.session++;
    this.stopBeat();
    this.started = false;
    this.guestSid = '';
    if (this.connection) {
      const conn = this.connection;
      this.connection = null;
      try {
        conn.close();
      } catch {}
    }

    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {}
      this.peer = null;
    }

    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.close();
      } catch {}
      this.broadcastChannel = null;
    }

    this.isConnected = false;
    this.processedMessageIds.clear();
  }
}

export const onlineMultiplayer = new OnlineMultiplayerManager();
