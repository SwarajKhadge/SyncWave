/**
 * SyncWave v2.0 Centralized Sync Server — Cloudflare Workers + Durable Objects
 * 100% Free-tier compatible control & signaling plane:
 * - v1.0: NTP-style clock sync, rooms, pre-loaded track scheduling, fade-in/out,
 *   mute/timed-mute, disconnect/block, stereo zones, atomic host handoff,
 *   dead-host failover, calibration chirp, guest DJ queue.
 * - v2.0: Live Host System-Audio Broadcast (WebRTC SDP/ICE signaling relays,
 *   liveMode room state, Host DJ Mode flag, and automatic Relay Tree assignment
 *   when rooms grow beyond 8 listeners — zero media bytes touch Cloudflare).
 */

export type Role = 'host' | 'listener';
export type StereoZone = 'stereo' | 'left' | 'right' | 'mono';
export type AudioSourceMode = 'live' | 'track';

export interface DeviceState {
  id: string;
  name: string;
  platform: 'android' | 'ios' | 'web' | 'desktop';
  role: Role;
  joinedAt: number;
  lastHeartbeatAt: number;
  bufferedTrackId: string | null;
  bufferProgress: number;
  muted: boolean;
  mutedUntil: number | null;
  muteReason: 'host' | 'self' | 'call' | 'quarantine' | 'dj' | null;
  stereoZone: StereoZone;
  offsetMs: number;
  rttMs: number | null;
  quarantined: boolean;
  /** v2.0: Relay parent ID for >8-device WebRTC tree fan-out (null = direct from host) */
  relayParentId: string | null;
  isRelayNode: boolean;
}

export interface TrackItem {
  id: string;
  title: string;
  url: string;
  addedBy: string;
  durationSec?: number;
}

export interface LiveBroadcastState {
  active: boolean;
  hostPlatform: 'android' | 'web' | 'desktop' | null;
  hostDjMuted: boolean;
  targetPlayoutDelayMs: number;
  startedAtMs: number;
}

export interface PlaybackState {
  mode: AudioSourceMode;
  track: TrackItem | null;
  status: 'idle' | 'buffering' | 'playing' | 'paused';
  anchorServerMs: number;
  anchorTrackMs: number;
  fadeInMs: number;
  fadeOutMs: number;
  live: LiveBroadcastState;
}

export interface RoomSnapshot {
  roomCode: string;
  createdAt: number;
  hostId: string | null;
  locked: boolean;
  playback: PlaybackState;
  devices: DeviceState[];
  queue: TrackItem[];
  guestSuggestions: TrackItem[];
}

export interface Env {
  SYNC_ROOM: DurableObjectNamespace;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const DIRECT_FANOUT_LIMIT = 8;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json(
        { ok: true, version: '2.0.0', serverTimeMs: Date.now() },
        { headers: CORS_HEADERS }
      );
    }

    if (url.pathname === '/api/rooms' && request.method === 'POST') {
      const code = generateRoomCode();
      return Response.json(
        { roomCode: code, serverTimeMs: Date.now() },
        { headers: CORS_HEADERS }
      );
    }

    const wsMatch = url.pathname.match(/^\/ws\/([A-Z0-9]{4,8})$/i);
    if (wsMatch) {
      const roomCode = wsMatch[1].toUpperCase();
      const id = env.SYNC_ROOM.idFromName(roomCode);
      const stub = env.SYNC_ROOM.get(id);
      return stub.fetch(request);
    }

    return new Response('SyncWave v2.0 Sync & Signaling Server', {
      status: 200,
      headers: CORS_HEADERS,
    });
  },
};

function generateRoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 4; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

export class SyncRoomDO implements DurableObject {
  private state: DurableObjectState;
  private sessions = new Map<string, WebSocket>();
  private devices = new Map<string, DeviceState>();
  private blockedIds = new Set<string>();
  private roomCode = '';
  private createdAt = Date.now();
  private hostId: string | null = null;
  private locked = false;
  private queue: TrackItem[] = [];
  private guestSuggestions: TrackItem[] = [];
  private playback: PlaybackState = {
    mode: 'live',
    track: null,
    status: 'idle',
    anchorServerMs: 0,
    anchorTrackMs: 0,
    fadeInMs: 800,
    fadeOutMs: 600,
    live: {
      active: false,
      hostPlatform: null,
      hostDjMuted: true,
      targetPlayoutDelayMs: 150,
      startedAtMs: 0,
    },
  };

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/ws\/([A-Z0-9]{4,8})$/i);
    if (match) this.roomCode = match[1].toUpperCase();

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const deviceId = url.searchParams.get('deviceId') || crypto.randomUUID();
    const name = (url.searchParams.get('name') || 'Device').slice(0, 32);
    const platform = (url.searchParams.get('platform') as DeviceState['platform']) || 'web';
    const wantHost = url.searchParams.get('role') === 'host';

    if (this.blockedIds.has(deviceId)) {
      server.accept();
      server.send(
        JSON.stringify({
          type: 'error',
          code: 'REMOVED_BY_HOST',
          message: 'You were removed from this room by the host.',
          recovery: 'Ask the host to unlock rejoin or start a new room.',
        })
      );
      server.close(4003, 'Blocked by host');
      return new Response(null, { status: 101, webSocket: client });
    }

    if (this.locked && this.hostId && deviceId !== this.hostId) {
      server.accept();
      server.send(
        JSON.stringify({
          type: 'error',
          code: 'ROOM_LOCKED',
          message: 'This room is currently locked by the host.',
          recovery: 'Ask the host to unlock the room, then tap Retry.',
        })
      );
      server.close(4004, 'Room locked');
      return new Response(null, { status: 101, webSocket: client });
    }

    server.accept();

    const assignHost = !this.hostId || (wantHost && this.devices.size === 0);
    if (assignHost) this.hostId = deviceId;

    const now = Date.now();
    const relayParentId = assignHost ? null : this.assignRelayParent();

    const device: DeviceState = {
      id: deviceId,
      name,
      platform,
      role: assignHost ? 'host' : 'listener',
      joinedAt: now,
      lastHeartbeatAt: now,
      bufferedTrackId: null,
      bufferProgress: 0,
      muted: false,
      mutedUntil: null,
      muteReason: null,
      stereoZone: 'stereo',
      offsetMs: 0,
      rttMs: null,
      quarantined: false,
      relayParentId,
      isRelayNode: false,
    };

    this.sessions.set(deviceId, server);
    this.devices.set(deviceId, device);

    this.sendTo(deviceId, {
      type: 'welcome',
      deviceId,
      serverTimeMs: now,
      snapshot: this.getSnapshot(),
    });

    this.broadcast(
      {
        type: 'toast',
        severity: 'info',
        message: `${device.name} joined as ${device.role}`,
      },
      deviceId
    );
    this.broadcastSnapshot();

    // If a live broadcast is already running, ask host (or assigned relay) to send a WebRTC offer
    if (!assignHost && this.playback.live.active && this.hostId) {
      const upstreamId = relayParentId || this.hostId;
      this.sendTo(upstreamId, {
        type: 'rtc_peer_needed',
        listenerId: deviceId,
        listenerName: device.name,
      });
    }

    server.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        this.handleMessage(deviceId, msg);
      } catch {
        this.sendTo(deviceId, {
          type: 'error',
          code: 'BAD_PAYLOAD',
          message: 'Ignored an unreadable sync packet.',
        });
      }
    });

    server.addEventListener('close', () => this.handleDisconnect(deviceId));
    server.addEventListener('error', () => this.handleDisconnect(deviceId));

    return new Response(null, { status: 101, webSocket: client });
  }

  /** v2.0: Star topology up to 8 listeners; automatic 2-level relay tree above 8 */
  private assignRelayParent(): string | null {
    const listeners = Array.from(this.devices.values()).filter((d) => d.role === 'listener');
    if (listeners.length < DIRECT_FANOUT_LIMIT) return null;

    // Prefer a connected desktop/web listener with lowest RTT as relay node
    const sorted = [...listeners].sort((a, b) => {
      const aScore = (a.platform === 'web' || a.platform === 'desktop' ? 0 : 50) + (a.rttMs ?? 120);
      const bScore = (b.platform === 'web' || b.platform === 'desktop' ? 0 : 50) + (b.rttMs ?? 120);
      return aScore - bScore;
    });
    const chosen = sorted[0];
    if (chosen) {
      chosen.isRelayNode = true;
      return chosen.id;
    }
    return null;
  }

  private handleMessage(senderId: string, msg: any) {
    const sender = this.devices.get(senderId);
    if (!sender) return;
    const now = Date.now();
    sender.lastHeartbeatAt = now;
    this.expireTimedMutes(now);

    switch (msg.type) {
      // --- v1.0 & v2.0 CLOCK SYNC ---
      case 'clock_ping': {
        this.sendTo(senderId, {
          type: 'clock_pong',
          t0: msg.t0,
          t1: now,
          t2: Date.now(),
        });
        if (typeof msg.lastRttMs === 'number' && msg.lastRttMs >= 0) {
          sender.rttMs = Math.round(msg.lastRttMs);
        }
        return;
      }

      // --- v2.0 WEBRTC SIGNALING RELAYS (ZERO MEDIA TRAFFIC ON CLOUDFLARE) ---
      case 'rtc_offer':
      case 'rtc_answer':
      case 'rtc_ice_candidate': {
        const targetId = String(msg.targetId || '');
        if (!targetId || !this.sessions.has(targetId)) return;
        this.sendTo(targetId, {
          ...msg,
          fromId: senderId,
        });
        return;
      }

      case 'rtc_request_stream': {
        if (!this.playback.live.active || !this.hostId || senderId === this.hostId) return;
        const upstreamId = sender.relayParentId && this.sessions.has(sender.relayParentId)
          ? sender.relayParentId
          : this.hostId;
        this.sendTo(upstreamId, {
          type: 'rtc_peer_needed',
          listenerId: senderId,
          listenerName: sender.name,
        });
        return;
      }

      // --- TELEMETRY ---
      case 'telemetry': {
        if (typeof msg.bufferProgress === 'number') {
          sender.bufferProgress = Math.max(0, Math.min(100, Math.round(msg.bufferProgress)));
        }
        if (typeof msg.bufferedTrackId === 'string') {
          sender.bufferedTrackId = msg.bufferedTrackId;
        }
        if (typeof msg.offsetMs === 'number') {
          sender.offsetMs = Math.round(msg.offsetMs);
        }
        if (typeof msg.quarantined === 'boolean') {
          sender.quarantined = msg.quarantined;
        }
        this.broadcastSnapshot();
        return;
      }

      // --- SELF MUTE / TIMED MUTE / PHONE CALL ---
      case 'set_self_mute': {
        sender.muted = Boolean(msg.muted);
        sender.muteReason = sender.muted ? (msg.reason || 'self') : null;
        sender.mutedUntil =
          sender.muted && typeof msg.durationMs === 'number' && msg.durationMs > 0
            ? now + msg.durationMs
            : null;
        this.broadcastSnapshot();
        return;
      }

      // --- GUEST DJ QUEUE ---
      case 'suggest_track': {
        if (msg.track?.title && msg.track?.url) {
          const item: TrackItem = {
            id: crypto.randomUUID(),
            title: String(msg.track.title).slice(0, 80),
            url: String(msg.track.url),
            addedBy: sender.name,
            durationSec: typeof msg.track.durationSec === 'number' ? msg.track.durationSec : undefined,
          };
          this.guestSuggestions.push(item);
          if (this.hostId) {
            this.sendTo(this.hostId, {
              type: 'toast',
              severity: 'info',
              message: `${sender.name} suggested "${item.title}"`,
            });
          }
          this.broadcastSnapshot();
        }
        return;
      }

      // --- DEAD-HOST FAILOVER ---
      case 'claim_host': {
        if (!this.hostId) {
          this.hostId = senderId;
          sender.role = 'host';
          sender.relayParentId = null;
          this.broadcast({
            type: 'toast',
            severity: 'info',
            message: `${sender.name} took over as host`,
          });
          this.broadcastSnapshot();
        }
        return;
      }

      // --- HOST v2.0 LIVE SYSTEM-AUDIO BROADCAST ---
      case 'host_start_live': {
        if (!this.requireHost(senderId)) return;
        this.playback.mode = 'live';
        this.playback.status = 'playing';
        this.playback.fadeInMs = typeof msg.fadeInMs === 'number' ? msg.fadeInMs : 800;
        this.playback.fadeOutMs = typeof msg.fadeOutMs === 'number' ? msg.fadeOutMs : 600;
        this.playback.live = {
          active: true,
          hostPlatform: sender.platform === 'ios' ? null : sender.platform,
          hostDjMuted: msg.hostDjMuted !== false,
          targetPlayoutDelayMs: typeof msg.targetPlayoutDelayMs === 'number' ? msg.targetPlayoutDelayMs : 150,
          startedAtMs: now,
        };
        this.broadcast({
          type: 'live_started',
          hostId: senderId,
          fadeInMs: this.playback.fadeInMs,
          targetPlayoutDelayMs: this.playback.live.targetPlayoutDelayMs,
        });
        this.broadcastSnapshot();

        // Trigger WebRTC offers to all currently connected listeners
        for (const d of this.devices.values()) {
          if (d.id === senderId) continue;
          const upstreamId = d.relayParentId && this.sessions.has(d.relayParentId) ? d.relayParentId : senderId;
          this.sendTo(upstreamId, {
            type: 'rtc_peer_needed',
            listenerId: d.id,
            listenerName: d.name,
          });
        }
        return;
      }

      case 'host_stop_live': {
        if (!this.requireHost(senderId)) return;
        const fadeOutMs = typeof msg.fadeOutMs === 'number' ? msg.fadeOutMs : this.playback.fadeOutMs;
        this.playback.live.active = false;
        this.playback.status = 'paused';
        this.broadcast({ type: 'live_stopped', fadeOutMs });
        this.broadcastSnapshot();
        return;
      }

      case 'host_set_dj_mute': {
        if (!this.requireHost(senderId)) return;
        this.playback.live.hostDjMuted = Boolean(msg.muted);
        this.broadcastSnapshot();
        return;
      }

      // --- HOST v1.0 TRACK URL MODE ---
      case 'host_load_track': {
        if (!this.requireHost(senderId)) return;
        if (this.playback.live.active) {
          this.playback.live.active = false;
          this.broadcast({ type: 'live_stopped', fadeOutMs: 400 });
        }
        const track: TrackItem = {
          id: msg.track?.id || crypto.randomUUID(),
          title: String(msg.track?.title || 'Untitled Track').slice(0, 80),
          url: String(msg.track?.url || ''),
          addedBy: sender.name,
          durationSec: msg.track?.durationSec,
        };
        this.playback = {
          ...this.playback,
          mode: 'track',
          track,
          status: 'buffering',
          anchorServerMs: now,
          anchorTrackMs: 0,
          fadeInMs: typeof msg.fadeInMs === 'number' ? msg.fadeInMs : 800,
          fadeOutMs: typeof msg.fadeOutMs === 'number' ? msg.fadeOutMs : 600,
        };
        for (const d of this.devices.values()) {
          d.bufferProgress = 0;
          d.bufferedTrackId = null;
        }
        this.broadcastSnapshot();
        return;
      }

      case 'host_play': {
        if (!this.requireHost(senderId)) return;
        const leadMs = typeof msg.leadMs === 'number' ? Math.max(400, Math.min(3000, msg.leadMs)) : 1500;
        const positionMs = typeof msg.positionMs === 'number' ? Math.max(0, msg.positionMs) : this.playback.anchorTrackMs;
        this.playback.mode = 'track';
        this.playback.status = 'playing';
        this.playback.anchorServerMs = now + leadMs;
        this.playback.anchorTrackMs = positionMs;
        this.playback.fadeInMs = typeof msg.fadeInMs === 'number' ? msg.fadeInMs : 800;
        this.broadcast({
          type: 'scheduled_play',
          anchorServerMs: this.playback.anchorServerMs,
          anchorTrackMs: this.playback.anchorTrackMs,
          fadeInMs: this.playback.fadeInMs,
        });
        this.broadcastSnapshot();
        return;
      }

      case 'host_pause': {
        if (!this.requireHost(senderId)) return;
        const fadeOutMs = typeof msg.fadeOutMs === 'number' ? msg.fadeOutMs : 600;
        if (this.playback.status === 'playing' && this.playback.mode === 'track') {
          const elapsed = Math.max(0, now - this.playback.anchorServerMs);
          this.playback.anchorTrackMs += elapsed;
        }
        this.playback.status = 'paused';
        this.playback.anchorServerMs = now;
        this.playback.fadeOutMs = fadeOutMs;
        this.broadcast({
          type: 'scheduled_pause',
          anchorTrackMs: this.playback.anchorTrackMs,
          fadeOutMs,
        });
        this.broadcastSnapshot();
        return;
      }

      case 'host_mute_device': {
        if (!this.requireHost(senderId)) return;
        const target = this.devices.get(msg.targetId);
        if (!target) return;
        target.muted = Boolean(msg.muted);
        target.muteReason = target.muted ? 'host' : null;
        target.mutedUntil =
          target.muted && typeof msg.durationMs === 'number' && msg.durationMs > 0
            ? now + msg.durationMs
            : null;
        this.sendTo(target.id, {
          type: 'toast',
          severity: 'info',
          message: target.muted
            ? target.mutedUntil
              ? `Host muted your speaker for ${Math.round((target.mutedUntil - now) / 60000)} min`
              : 'Host muted your speaker'
            : 'Host unmuted your speaker',
        });
        this.broadcastSnapshot();
        return;
      }

      case 'host_disconnect_device': {
        if (!this.requireHost(senderId)) return;
        const targetId = String(msg.targetId || '');
        if (targetId === senderId) return;
        if (msg.blockRejoin) this.blockedIds.add(targetId);
        const ws = this.sessions.get(targetId);
        if (ws) {
          this.sendTo(targetId, {
            type: 'kicked',
            message: 'You were disconnected by the host.',
            blocked: Boolean(msg.blockRejoin),
          });
          ws.close(4003, 'Disconnected by host');
        }
        this.handleDisconnect(targetId);
        return;
      }

      case 'host_set_stereo_zone': {
        if (!this.requireHost(senderId)) return;
        const target = this.devices.get(msg.targetId);
        const zone = msg.zone as StereoZone;
        if (!target || !['stereo', 'left', 'right', 'mono'].includes(zone)) return;
        target.stereoZone = zone;
        this.broadcastSnapshot();
        return;
      }

      case 'host_transfer': {
        if (!this.requireHost(senderId)) return;
        const target = this.devices.get(msg.targetId);
        if (!target || target.id === senderId) return;
        sender.role = 'listener';
        target.role = 'host';
        target.relayParentId = null;
        this.hostId = target.id;
        if (this.playback.live.active) {
          this.playback.live.active = false;
          this.broadcast({ type: 'live_stopped', fadeOutMs: 400 });
        }
        this.broadcast({
          type: 'host_transferred',
          newHostId: target.id,
          newHostName: target.name,
        });
        this.broadcast({
          type: 'toast',
          severity: 'info',
          message: `${target.name} is now the host`,
        });
        this.broadcastSnapshot();
        return;
      }

      case 'host_approve_suggestion': {
        if (!this.requireHost(senderId)) return;
        const idx = this.guestSuggestions.findIndex((t) => t.id === msg.trackId);
        if (idx >= 0) {
          const [approved] = this.guestSuggestions.splice(idx, 1);
          this.queue.push(approved);
          this.broadcastSnapshot();
        }
        return;
      }

      case 'host_dismiss_suggestion': {
        if (!this.requireHost(senderId)) return;
        this.guestSuggestions = this.guestSuggestions.filter((t) => t.id !== msg.trackId);
        this.broadcastSnapshot();
        return;
      }

      case 'host_trigger_chirp': {
        if (!this.requireHost(senderId)) return;
        this.broadcast({
          type: 'calibration_chirp',
          chirpServerMs: now + 600,
        });
        return;
      }

      case 'host_lock_room': {
        if (!this.requireHost(senderId)) return;
        this.locked = Boolean(msg.locked);
        this.broadcastSnapshot();
        return;
      }

      case 'host_end_room': {
        if (!this.requireHost(senderId)) return;
        this.broadcast({
          type: 'room_ended',
          message: 'The host ended this room.',
        });
        for (const ws of this.sessions.values()) {
          try { ws.close(1000, 'Room ended'); } catch {}
        }
        this.sessions.clear();
        this.devices.clear();
        this.hostId = null;
        return;
      }
    }
  }

  private requireHost(deviceId: string): boolean {
    if (deviceId !== this.hostId) {
      this.sendTo(deviceId, {
        type: 'error',
        code: 'HOST_ONLY',
        message: 'Only the current host can perform that action.',
      });
      return false;
    }
    return true;
  }

  private expireTimedMutes(now: number) {
    let changed = false;
    for (const d of this.devices.values()) {
      if (d.muted && d.mutedUntil && now >= d.mutedUntil) {
        d.muted = false;
        d.mutedUntil = null;
        d.muteReason = null;
        changed = true;
      }
    }
    if (changed) this.broadcastSnapshot();
  }

  private handleDisconnect(deviceId: string) {
    const dev = this.devices.get(deviceId);
    this.sessions.delete(deviceId);
    this.devices.delete(deviceId);
    if (!dev) return;

    if (this.hostId === deviceId) {
      const now = Date.now();
      if (this.playback.status === 'playing' && this.playback.mode === 'track') {
        const elapsed = Math.max(0, now - this.playback.anchorServerMs);
        this.playback.anchorTrackMs += elapsed;
      }
      this.playback.status = 'paused';
      this.playback.live.active = false;
      this.hostId = null;

      const candidates = Array.from(this.devices.values()).sort((a, b) => {
        const rttA = a.rttMs ?? 999;
        const rttB = b.rttMs ?? 999;
        if (rttA !== rttB) return rttA - rttB;
        return a.joinedAt - b.joinedAt;
      });

      this.broadcast({
        type: 'host_disconnected',
        suggestedNextHostId: candidates[0]?.id || null,
        message: 'The host lost connection. Music is paused safely to prevent drift.',
      });
    } else {
      this.broadcast({
        type: 'toast',
        severity: 'info',
        message: `${dev.name} left the room`,
      });
    }

    this.broadcastSnapshot();
  }

  private getSnapshot(): RoomSnapshot {
    return {
      roomCode: this.roomCode,
      createdAt: this.createdAt,
      hostId: this.hostId,
      locked: this.locked,
      playback: this.playback,
      devices: Array.from(this.devices.values()),
      queue: this.queue,
      guestSuggestions: this.guestSuggestions,
    };
  }

  private sendTo(deviceId: string, payload: unknown) {
    const ws = this.sessions.get(deviceId);
    if (ws) {
      try { ws.send(JSON.stringify(payload)); } catch {}
    }
  }

  private broadcast(payload: unknown, excludeId?: string) {
    const raw = JSON.stringify(payload);
    for (const [id, ws] of this.sessions.entries()) {
      if (id === excludeId) continue;
      try { ws.send(raw); } catch {}
    }
  }

  private broadcastSnapshot() {
    this.broadcast({
      type: 'snapshot',
      serverTimeMs: Date.now(),
      snapshot: this.getSnapshot(),
    });
  }
}
