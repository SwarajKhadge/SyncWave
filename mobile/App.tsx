import React, { useEffect, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  Platform,
  SafeAreaView,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { StatusBar } from 'expo-status-bar';
import {
  AudioContext,
  AudioBuffer,
  AudioBufferSourceNode,
  GainNode,
  StereoPannerNode,
} from 'react-native-audio-api';
import {
  mediaDevices,
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
  MediaStream,
} from 'react-native-webrtc';

type Role = 'host' | 'listener';
type StereoZone = 'stereo' | 'left' | 'right' | 'mono';

interface DeviceState {
  id: string;
  name: string;
  platform: 'android' | 'ios' | 'web' | 'desktop';
  role: Role;
  muted: boolean;
  mutedUntil: number | null;
  stereoZone: StereoZone;
  rttMs: number | null;
  quarantined: boolean;
  isRelayNode?: boolean;
}

interface TrackItem {
  id: string;
  title: string;
  url: string;
  addedBy: string;
}

interface RoomSnapshot {
  roomCode: string;
  hostId: string | null;
  locked: boolean;
  playback: {
    mode: 'live' | 'track';
    track: TrackItem | null;
    status: 'idle' | 'buffering' | 'playing' | 'paused';
    anchorServerMs: number;
    anchorTrackMs: number;
    fadeInMs: number;
    fadeOutMs: number;
    live: {
      active: boolean;
      hostPlatform: string | null;
      hostDjMuted: boolean;
      targetPlayoutDelayMs: number;
    };
  };
  devices: DeviceState[];
  guestSuggestions: TrackItem[];
}

interface ErrorBannerState {
  title: string;
  message: string;
  tip?: string;
  actionLabel?: string;
  onAction?: () => void;
}

const DEFAULT_SERVER_URL = 'wss://syncwave.swarajkhadge.workers.dev';
const ICE_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

const ONBOARDING_BANNERS: Record<string, { title: string; body: string }> = {
  lobby: {
    title: 'One room, any host',
    body: 'Start a room to broadcast live phone/laptop audio to everyone, or enter a 4-letter code to join as a synced speaker.',
  },
  created: {
    title: 'Share to a laptop in one tap',
    body: 'Tap "Share to Laptop" to send a join link over WhatsApp, Telegram, or AirDrop—laptops join right in the browser with no install.',
  },
  androidLive: {
    title: 'Why Android asks for screen-share permission',
    body: 'Android uses its MediaProjection prompt to copy non-DRM audio playing on your phone. SyncWave immediately discards all video and only streams sound.',
  },
  buffering: {
    title: 'Why Track Mode waits 1.5 seconds',
    body: 'SyncWave aligns clocks and pre-loads audio so every speaker starts on the exact same beat with a smooth ear-friendly fade-in.',
  },
  calibrate: {
    title: 'Match speaker timing once',
    body: 'If you hear a slight echo on this phone, nudge the delay trim buttons (-5 ms / +5 ms). Your setting is saved automatically.',
  },
};

function enableStereoOpus(sdp: string): string {
  return sdp.replace(/a=fmtp:(\d+) (.+)/g, (match, pt, params) => {
    if (!sdp.includes(`a=rtpmap:${pt} opus/48000`)) return match;
    let p = params;
    if (!p.includes('stereo=1')) p += ';stereo=1;sprop-stereo=1';
    if (!p.includes('maxaveragebitrate')) p += ';maxaveragebitrate=128000';
    return `a=fmtp:${pt} ${p}`;
  });
}

export default function App() {
  const [serverUrl, setServerUrl] = useState(DEFAULT_SERVER_URL);
  const [webAppUrl, setWebAppUrl] = useState('https://your-syncwave-web.netlify.app');
  const [deviceName, setDeviceName] = useState(Platform.OS === 'ios' ? 'iPhone' : 'Android Phone');
  const [roomCodeInput, setRoomCodeInput] = useState('');
  const [trackUrlInput, setTrackUrlInput] = useState('');
  const [suggestTitle, setSuggestTitle] = useState('');
  const [suggestUrl, setSuggestUrl] = useState('');
  const [hostTab, setHostTab] = useState<'live' | 'track'>(Platform.OS === 'android' ? 'live' : 'track');
  const [hostDjMuted, setHostDjMuted] = useState(true);
  const [isBroadcastingLive, setIsBroadcastingLive] = useState(false);

  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [bestRttMs, setBestRttMs] = useState<number | null>(null);
  const [localOffsetMs, setLocalOffsetMs] = useState(0);
  const [fadeInMs] = useState(800);
  const [fadeOutMs] = useState(600);
  const [pocketMode, setPocketMode] = useState(false);
  const [hostDropped, setHostDropped] = useState(false);

  const [onboardingKey, setOnboardingKey] = useState<string | null>('lobby');
  const [dismissedTips, setDismissedTips] = useState<Record<string, boolean>>({});
  const [errorBanner, setErrorBanner] = useState<ErrorBannerState | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const deviceIdRef = useRef<string>(`mob-${Math.random().toString(36).slice(2, 10)}`);
  const wsRef = useRef<WebSocket | null>(null);
  const clockOffsetRef = useRef<number>(0);
  const pingSamplesRef = useRef<Array<{ rtt: number; offset: number }>>([]);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // v1.0 Low-latency Track Audio Engine
  const audioCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const pannerNodeRef = useRef<StereoPannerNode | null>(null);
  const audioBufferRef = useRef<AudioBuffer | null>(null);
  const sourceNodeRef = useRef<AudioBufferSourceNode | null>(null);
  const loadedTrackIdRef = useRef<string | null>(null);
  const quarantinedRef = useRef<boolean>(false);

  // v2.0 WebRTC Live Broadcast & Receiver Refs
  const hostLiveStreamRef = useRef<MediaStream | null>(null);
  const hostPeersRef = useRef<Map<string, any>>(new Map());
  const listenerPeerRef = useRef<any>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);

  useEffect(() => {
    (async () => {
      const savedId = await AsyncStorage.getItem('syncwave_device_id');
      if (savedId) deviceIdRef.current = savedId;
      else await AsyncStorage.setItem('syncwave_device_id', deviceIdRef.current);

      const savedServer = await AsyncStorage.getItem('syncwave_server_url');
      if (savedServer) setServerUrl(savedServer);

      const savedWeb = await AsyncStorage.getItem('syncwave_web_url');
      if (savedWeb) setWebAppUrl(savedWeb);

      const savedName = await AsyncStorage.getItem('syncwave_device_name');
      if (savedName) setDeviceName(savedName);

      const savedOffset = await AsyncStorage.getItem('syncwave_offset_ms');
      if (savedOffset) setLocalOffsetMs(Number(savedOffset) || 0);

      const savedTips = await AsyncStorage.getItem('syncwave_dismissed_tips');
      if (savedTips) {
        const parsed = JSON.parse(savedTips);
        setDismissedTips(parsed);
        if (parsed.lobby) setOnboardingKey(null);
      }
    })();

    // Phone-call auto-mute & seamless return
    const sub = AppState.addEventListener('change', (nextState) => {
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
      if (nextState === 'inactive') {
        sendWS({ type: 'set_self_mute', muted: true, reason: 'call' });
      } else if (nextState === 'active') {
        sendWS({ type: 'set_self_mute', muted: false, reason: 'call' });
      }
    });

    return () => {
      sub.remove();
      cleanupRoom();
    };
  }, []);

  useEffect(() => {
    if (pocketMode) activateKeepAwakeAsync('pocket-speaker').catch(() => {});
    else deactivateKeepAwake('pocket-speaker');
  }, [pocketMode]);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3000);
  };

  const triggerOnboarding = (key: string) => {
    if (!dismissedTips[key]) setOnboardingKey(key);
  };

  const dismissOnboarding = async (key: string) => {
    const next = { ...dismissedTips, [key]: true };
    setDismissedTips(next);
    setOnboardingKey(null);
    await AsyncStorage.setItem('syncwave_dismissed_tips', JSON.stringify(next));
  };

  const resetOnboardingTips = async () => {
    setDismissedTips({});
    await AsyncStorage.removeItem('syncwave_dismissed_tips');
    setOnboardingKey(snapshot ? 'androidLive' : 'lobby');
  };

  const sendWS = (payload: unknown) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
    }
  };

  const getMyDevice = (snap: RoomSnapshot | null = snapshot) =>
    snap?.devices.find((d) => d.id === deviceIdRef.current) || null;

  // --- v2.0 LIVE ANDROID AUDIO CAPTURE & WEBRTC BROADCAST ---
  const startAndroidLiveBroadcast = async () => {
    if (Platform.OS !== 'android') {
      setErrorBanner({
        title: 'Live system audio is Android & PC only',
        message: 'iOS blocks apps from capturing audio playing in other apps.',
        tip: 'Use Track Link Mode to host from iPhone, or let an Android/laptop host while iPhone listens live.',
        actionLabel: 'Use Track Mode',
        onAction: () => {
          setErrorBanner(null);
          setHostTab('track');
        },
      });
      return;
    }

    triggerOnboarding('androidLive');
    try {
      const stream = (await (mediaDevices as any).getDisplayMedia({
        video: true,
        audio: true,
      })) as MediaStream;

      // Discard video track immediately so broadcast stays 100% audio-only
      stream.getVideoTracks().forEach((t: any) => {
        t.stop();
        stream.removeTrack(t);
      });

      if (stream.getAudioTracks().length === 0) {
        setErrorBanner({
          title: 'Audio capture permission not granted',
          message: 'Android started screen projection without an audio track.',
          tip: 'Ensure you are on Android 10+ and allow media audio sharing when prompted.',
          actionLabel: 'Try Again',
          onAction: () => {
            setErrorBanner(null);
            startAndroidLiveBroadcast();
          },
        });
        return;
      }

      stopTrackAudio(200);
      hostLiveStreamRef.current = stream;
      setIsBroadcastingLive(true);
      showToast('Live phone audio broadcast started (non-DRM apps)');

      sendWS({
        type: 'host_start_live',
        hostDjMuted,
        fadeInMs,
        targetPlayoutDelayMs: 150,
      });
    } catch {
      setErrorBanner({
        title: 'Could not start Android audio capture',
        message: 'Android stopped or denied the MediaProjection audio permission.',
        tip: 'Keep the SyncWave notification active while broadcasting, or switch to Track Link Mode.',
        actionLabel: 'Use Track Mode',
        onAction: () => {
          setErrorBanner(null);
          setHostTab('track');
        },
      });
    }
  };

  const stopLiveBroadcast = () => {
    if (hostLiveStreamRef.current) {
      hostLiveStreamRef.current.getTracks().forEach((t: any) => t.stop());
      hostLiveStreamRef.current = null;
    }
    for (const pc of hostPeersRef.current.values()) {
      try { pc.close(); } catch {}
    }
    hostPeersRef.current.clear();
    setIsBroadcastingLive(false);
    sendWS({ type: 'host_stop_live', fadeOutMs });
  };

  const createOfferForListener = async (listenerId: string) => {
    const stream = hostLiveStreamRef.current;
    if (!stream) return;
    const old = hostPeersRef.current.get(listenerId);
    if (old) { try { old.close(); } catch {} }

    const pc: any = new RTCPeerConnection(ICE_CONFIG);
    hostPeersRef.current.set(listenerId, pc);
    stream.getAudioTracks().forEach((t: any) => pc.addTrack(t, stream));

    pc.addEventListener('icecandidate', (e: any) => {
      if (e.candidate) sendWS({ type: 'rtc_ice_candidate', targetId: listenerId, candidate: e.candidate });
    });

    const offer = await pc.createOffer({});
    offer.sdp = enableStereoOpus(offer.sdp);
    await pc.setLocalDescription(offer);
    sendWS({ type: 'rtc_offer', targetId: listenerId, sdp: pc.localDescription });
  };

  const handleIncomingOffer = async (fromId: string, sdp: any) => {
    if (listenerPeerRef.current) { try { listenerPeerRef.current.close(); } catch {} }
    const pc: any = new RTCPeerConnection(ICE_CONFIG);
    listenerPeerRef.current = pc;

    pc.addEventListener('icecandidate', (e: any) => {
      if (e.candidate) sendWS({ type: 'rtc_ice_candidate', targetId: fromId, candidate: e.candidate });
    });

    pc.addEventListener('track', (ev: any) => {
      const stream = ev.streams?.[0];
      if (!stream) return;
      remoteStreamRef.current = stream;
      const me = getMyDevice();
      stream.getAudioTracks().forEach((t: any) => {
        t.enabled = !(me?.muted || quarantinedRef.current);
      });
      showToast('Connected to live host audio');
      triggerOnboarding('calibrate');
    });

    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    const answer = await pc.createAnswer();
    answer.sdp = enableStereoOpus(answer.sdp);
    await pc.setLocalDescription(answer);
    sendWS({ type: 'rtc_answer', targetId: fromId, sdp: pc.localDescription });
  };

  const stopListenerLive = () => {
    if (remoteStreamRef.current) {
      remoteStreamRef.current.getAudioTracks().forEach((t: any) => { t.enabled = false; });
      remoteStreamRef.current = null;
    }
    if (listenerPeerRef.current) {
      try { listenerPeerRef.current.close(); } catch {}
      listenerPeerRef.current = null;
    }
  };

  // --- v1.0 TRACK AUDIO ENGINE (Smooth Fade-In/Out + Stereo Zones) ---
  const ensureAudioEngine = () => {
    if (!audioCtxRef.current) {
      const ctx = new AudioContext();
      const gain = ctx.createGain();
      gain.gain.value = 0;
      const panner = ctx.createStereoPanner();
      gain.connect(panner);
      panner.connect(ctx.destination);
      audioCtxRef.current = ctx;
      gainNodeRef.current = gain;
      pannerNodeRef.current = panner;
    }
    return audioCtxRef.current;
  };

  const applyStereoZone = (zone: StereoZone) => {
    const ctx = audioCtxRef.current;
    const panner = pannerNodeRef.current;
    if (!ctx || !panner) return;
    panner.pan.setTargetAtTime(zone === 'left' ? -1 : zone === 'right' ? 1 : 0, ctx.currentTime, 0.03);
  };

  const rampGain = (target: number, durationMs: number) => {
    const ctx = audioCtxRef.current;
    const gain = gainNodeRef.current;
    if (!ctx || !gain) return;
    const now = ctx.currentTime;
    const dur = Math.max(0.03, durationMs / 1000);
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(gain.gain.value, now);
    gain.gain.linearRampToValueAtTime(target, now + dur);
  };

  const stopTrackAudio = (fadeMs = fadeOutMs) => {
    const src = sourceNodeRef.current;
    if (!src) return;
    sourceNodeRef.current = null;
    rampGain(0, fadeMs);
    setTimeout(() => { try { src.stop(); src.disconnect(); } catch {} }, Math.max(60, fadeMs + 40));
  };

  const loadAndBufferTrack = async (track: TrackItem) => {
    if (!track.url || loadedTrackIdRef.current === track.id) return;
    triggerOnboarding('buffering');
    try {
      const ctx = ensureAudioEngine();
      const res = await fetch(track.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const arrayBuf = await res.arrayBuffer();
      sendWS({ type: 'telemetry', bufferedTrackId: track.id, bufferProgress: 60 });
      audioBufferRef.current = await ctx.decodeAudioData(arrayBuf);
      loadedTrackIdRef.current = track.id;
      sendWS({ type: 'telemetry', bufferedTrackId: track.id, bufferProgress: 100 });
      showToast('Track pre-loaded in memory');
    } catch {
      setErrorBanner({
        title: 'Could not load audio track',
        message: 'Verify that the URL points to a direct MP3/WAV file.',
        tip: 'Or switch to Live Phone Audio mode to broadcast directly from your music player.',
        actionLabel: 'Retry',
        onAction: () => { setErrorBanner(null); loadAndBufferTrack(track); },
      });
    }
  };

  const scheduleSyncedPlay = (anchorServerMs: number, anchorTrackMs: number, rampInMs = 800, snap: RoomSnapshot | null = snapshot) => {
    const buffer = audioBufferRef.current;
    if (!buffer) return;
    const ctx = ensureAudioEngine();
    stopTrackAudio(60);

    const me = getMyDevice(snap);
    const nowServerMs = Date.now() + clockOffsetRef.current;
    const delayMs = anchorServerMs - nowServerMs + localOffsetMs;

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    if (gainNodeRef.current) src.connect(gainNodeRef.current);

    let startWhen = ctx.currentTime;
    let offsetSec = anchorTrackMs / 1000;
    if (delayMs >= 0) startWhen = ctx.currentTime + delayMs / 1000;
    else offsetSec = Math.max(0, (anchorTrackMs - delayMs) / 1000);
    if (offsetSec >= buffer.duration) return;

    applyStereoZone(me?.stereoZone || 'stereo');
    const targetGain = me?.muted || quarantinedRef.current ? 0 : 1;
    if (gainNodeRef.current) {
      gainNodeRef.current.gain.cancelScheduledValues(ctx.currentTime);
      gainNodeRef.current.gain.setValueAtTime(0, startWhen);
      gainNodeRef.current.gain.linearRampToValueAtTime(targetGain, startWhen + Math.max(0.05, rampInMs / 1000));
    }

    src.start(startWhen, offsetSec);
    sourceNodeRef.current = src;
    triggerOnboarding('calibrate');
  };

  const playCalibrationChirp = (chirpServerMs: number) => {
    const ctx = ensureAudioEngine();
    const nowServerMs = Date.now() + clockOffsetRef.current;
    const delaySec = Math.max(0.02, (chirpServerMs - nowServerMs) / 1000);
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime + delaySec);
    osc.frequency.exponentialRampToValueAtTime(1760, ctx.currentTime + delaySec + 0.18);
    g.gain.setValueAtTime(0.001, ctx.currentTime + delaySec);
    g.gain.linearRampToValueAtTime(0.25, ctx.currentTime + delaySec + 0.03);
    g.gain.linearRampToValueAtTime(0.001, ctx.currentTime + delaySec + 0.2);
    osc.connect(g); g.connect(ctx.destination);
    osc.start(ctx.currentTime + delaySec);
    osc.stop(ctx.currentTime + delaySec + 0.22);
  };

  const handleClockPong = (msg: { t0: number; t1: number; t2: number }) => {
    const t3 = Date.now();
    const rtt = t3 - msg.t0;
    const offset = (msg.t1 - msg.t0 + (msg.t2 - t3)) / 2;
    pingSamplesRef.current.push({ rtt, offset });
    if (pingSamplesRef.current.length > 10) pingSamplesRef.current.shift();

    const best = [...pingSamplesRef.current].sort((a, b) => a.rtt - b.rtt)[0];
    clockOffsetRef.current = best.offset;
    setBestRttMs(Math.round(best.rtt));

    const shouldQuarantine = rtt > 350 && pingSamplesRef.current.slice(-3).every((s) => s.rtt > 350);
    if (shouldQuarantine !== quarantinedRef.current) {
      quarantinedRef.current = shouldQuarantine;
      rampGain(shouldQuarantine ? 0 : getMyDevice()?.muted ? 0 : 1, 350);
      if (remoteStreamRef.current) {
        remoteStreamRef.current.getAudioTracks().forEach((t: any) => {
          t.enabled = !(shouldQuarantine || getMyDevice()?.muted);
        });
      }
      sendWS({ type: 'telemetry', quarantined: shouldQuarantine });
      if (shouldQuarantine) showToast('Connection jitter high — softly muted while re-syncing');
    }
  };

  const connectToRoom = async (code: string, wantHost: boolean) => {
    const cleanBase = serverUrl.trim().replace(/\/+$/, '');
    if (!cleanBase) {
      setErrorBanner({
        title: 'Sync Server URL required',
        message: 'Enter your Cloudflare Worker URL (wss://syncwave.swarajkhadge.workers.dev).',
      });
      return;
    }

    await AsyncStorage.setItem('syncwave_server_url', cleanBase);
    await AsyncStorage.setItem('syncwave_web_url', webAppUrl.trim());
    await AsyncStorage.setItem('syncwave_device_name', deviceName.trim() || 'Phone');

    const wsBase = cleanBase.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
    const qs = `deviceId=${encodeURIComponent(deviceIdRef.current)}&name=${encodeURIComponent(
      deviceName.trim() || 'Phone'
    )}&platform=${Platform.OS === 'ios' ? 'ios' : 'android'}&role=${wantHost ? 'host' : 'listener'}`;

    setErrorBanner(null);
    const ws = new WebSocket(`${wsBase}/ws/${code.toUpperCase()}?${qs}`);
    wsRef.current = ws;

    ws.onopen = () => {
      setHostDropped(false);
      for (let i = 0; i < 6; i++) {
        setTimeout(() => sendWS({ type: 'clock_ping', t0: Date.now(), lastRttMs: bestRttMs }), i * 180);
      }
      if (pingTimerRef.current) clearInterval(pingTimerRef.current);
      pingTimerRef.current = setInterval(() => {
        sendWS({ type: 'clock_ping', t0: Date.now(), lastRttMs: bestRttMs });
      }, 5000);
      if (wantHost) triggerOnboarding('created');
    };

    ws.onmessage = async (ev) => {
      const msg = JSON.parse(String(ev.data));
      switch (msg.type) {
        case 'welcome':
        case 'snapshot': {
          const snap: RoomSnapshot = msg.snapshot;
          setSnapshot(snap);
          const me = getMyDevice(snap);
          if (me) {
            if (sourceNodeRef.current) {
              applyStereoZone(me.stereoZone);
              rampGain(me.muted || quarantinedRef.current ? 0 : 1, 300);
            }
            if (remoteStreamRef.current) {
              remoteStreamRef.current.getAudioTracks().forEach((t: any) => {
                t.enabled = !(me.muted || quarantinedRef.current);
              });
            }
          }
          if (snap.playback.mode === 'track' && snap.playback.track) {
            loadAndBufferTrack(snap.playback.track);
          }
          break;
        }
        case 'clock_pong':
          handleClockPong(msg);
          break;
        case 'rtc_peer_needed':
          await createOfferForListener(msg.listenerId);
          break;
        case 'rtc_offer':
          await handleIncomingOffer(msg.fromId, msg.sdp);
          break;
        case 'rtc_answer': {
          const pc = hostPeersRef.current.get(msg.fromId);
          if (pc) await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
          break;
        }
        case 'rtc_ice_candidate': {
          const pc = hostPeersRef.current.get(msg.fromId) || listenerPeerRef.current;
          if (pc && msg.candidate) {
            try { await pc.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch {}
          }
          break;
        }
        case 'live_stopped':
          stopListenerLive();
          showToast('Live broadcast ended by host');
          break;
        case 'scheduled_play':
          scheduleSyncedPlay(msg.anchorServerMs, msg.anchorTrackMs, msg.fadeInMs);
          break;
        case 'scheduled_pause':
          stopTrackAudio(msg.fadeOutMs);
          break;
        case 'calibration_chirp':
          playCalibrationChirp(msg.chirpServerMs);
          break;
        case 'toast':
          showToast(msg.message);
          break;
        case 'host_disconnected':
          stopTrackAudio(400);
          stopListenerLive();
          setHostDropped(true);
          break;
        case 'host_transferred':
          setHostDropped(false);
          break;
        case 'kicked':
        case 'room_ended':
          cleanupRoom();
          setErrorBanner({
            title: msg.type === 'kicked' ? 'Disconnected by host' : 'Room ended',
            message: msg.message,
            tip: 'Create a new room or join another 4-letter code anytime.',
          });
          break;
        case 'error':
          setErrorBanner({ title: 'Room notice', message: msg.message, tip: msg.recovery });
          break;
      }
    };

    ws.onerror = () => {
      setErrorBanner({
        title: 'Could not reach the Sync Server',
        message: 'Check your mobile data/Wi-Fi or verify the Sync Server URL.',
        tip: 'Ensure the URL starts with wss:// and has no trailing /health.',
        actionLabel: 'Retry',
        onAction: () => connectToRoom(code, wantHost),
      });
    };
  };

  const cleanupRoom = () => {
    if (hostLiveStreamRef.current) stopLiveBroadcast();
    stopTrackAudio(250);
    stopListenerLive();
    if (pingTimerRef.current) clearInterval(pingTimerRef.current);
    if (wsRef.current) { try { wsRef.current.close(); } catch {} wsRef.current = null; }
    loadedTrackIdRef.current = null;
    audioBufferRef.current = null;
    setSnapshot(null);
    setBestRttMs(null);
    setHostDropped(false);
    setPocketMode(false);
    setIsBroadcastingLive(false);
  };

  const handleCreateRoom = async () => {
    const cleanBase = serverUrl.trim().replace(/\/+$/, '');
    if (!cleanBase) return connectToRoom('', true);
    try {
      const httpBase = cleanBase.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:');
      const res = await fetch(`${httpBase}/api/rooms`, { method: 'POST' });
      const data = await res.json();
      connectToRoom(data.roomCode, true);
    } catch {
      const code = Math.random().toString(36).substring(2, 6).toUpperCase();
      connectToRoom(code, true);
    }
  };

  const shareToLaptop = async () => {
    if (!snapshot) return;
    const cleanWeb = webAppUrl.trim().replace(/\/+$/, '');
    const joinLink = `${cleanWeb}?room=${snapshot.roomCode}&server=${encodeURIComponent(serverUrl.trim())}`;
    try {
      await Share.share({
        title: `Join SyncWave Room ${snapshot.roomCode}`,
        message: `Join my SyncWave synced speaker room (${snapshot.roomCode}) on your laptop or phone — no install needed:\n${joinLink}`,
        url: joinLink,
      });
    } catch {
      showToast('Could not open native share sheet');
    }
  };

  const adjustOffset = async (delta: number) => {
    const next = Math.max(-250, Math.min(250, localOffsetMs + delta));
    setLocalOffsetMs(next);
    await AsyncStorage.setItem('syncwave_offset_ms', String(next));
    sendWS({ type: 'telemetry', offsetMs: next });
  };

  const me = getMyDevice();
  const isHost = me?.role === 'host';

  if (pocketMode) {
    return (
      <TouchableOpacity style={styles.pocketScreen} activeOpacity={1} onPress={() => setPocketMode(false)}>
        <StatusBar hidden />
        <Text style={styles.pocketText}>Pocket Speaker Mode Active</Text>
        <Text style={styles.pocketSub}>Tap anywhere to wake screen</Text>
      </TouchableOpacity>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.header}>
          <Text style={styles.brand}>SyncWave</Text>
          <View style={styles.pillRow}>
            {snapshot && <Text style={styles.pillLive}>ROOM {snapshot.roomCode}</Text>}
            {snapshot?.playback?.live?.active && <Text style={styles.pillOnAir}>ON AIR</Text>}
            {me && <Text style={styles.pill}>{me.role.toUpperCase()}</Text>}
            {bestRttMs !== null && <Text style={styles.pill}>{bestRttMs} ms</Text>}
            <TouchableOpacity style={styles.helpBtn} onPress={resetOnboardingTips}>
              <Text style={styles.helpBtnText}>?</Text>
            </TouchableOpacity>
          </View>
        </View>

        {errorBanner && (
          <View style={[styles.banner, styles.bannerError]}>
            <Text style={styles.bannerTitle}>{errorBanner.title}</Text>
            <Text style={styles.bannerBody}>{errorBanner.message}</Text>
            {errorBanner.tip ? <Text style={styles.bannerTip}>Next time: {errorBanner.tip}</Text> : null}
            <View style={styles.row}>
              {errorBanner.actionLabel && errorBanner.onAction && (
                <TouchableOpacity style={styles.btnPrimarySm} onPress={errorBanner.onAction}>
                  <Text style={styles.btnText}>{errorBanner.actionLabel}</Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity style={styles.btnGhostSm} onPress={() => setErrorBanner(null)}>
                <Text style={styles.btnGhostText}>Dismiss</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {hostDropped && (
          <View style={[styles.banner, styles.bannerWarn]}>
            <Text style={styles.bannerTitle}>The host lost connection</Text>
            <Text style={styles.bannerBody}>Audio paused safely to prevent echo. Any phone or PC can take over now.</Text>
            <TouchableOpacity style={styles.btnPrimarySm} onPress={() => sendWS({ type: 'claim_host' })}>
              <Text style={styles.btnText}>Claim Host</Text>
            </TouchableOpacity>
          </View>
        )}

        {onboardingKey && ONBOARDING_BANNERS[onboardingKey] && (
          <View style={[styles.banner, styles.bannerInfo]}>
            <Text style={styles.bannerTitle}>{ONBOARDING_BANNERS[onboardingKey].title}</Text>
            <Text style={styles.bannerBody}>{ONBOARDING_BANNERS[onboardingKey].body}</Text>
            <TouchableOpacity style={styles.btnGhostSm} onPress={() => dismissOnboarding(onboardingKey)}>
              <Text style={styles.btnGhostText}>Got it</Text>
            </TouchableOpacity>
          </View>
        )}

        {!snapshot ? (
          <View style={styles.panel}>
            <Text style={styles.sectionTitle}>Connect to SyncWave</Text>
            <Text style={styles.label}>Sync Server URL</Text>
            <TextInput
              style={styles.input}
              value={serverUrl}
              onChangeText={setServerUrl}
              placeholder="wss://syncwave.swarajkhadge.workers.dev"
              placeholderTextColor="#64748B"
              autoCapitalize="none"
            />
            <Text style={styles.label}>Companion Web App URL (for Share to Laptop)</Text>
            <TextInput
              style={styles.input}
              value={webAppUrl}
              onChangeText={setWebAppUrl}
              placeholder="https://your-syncwave-web.netlify.app"
              placeholderTextColor="#64748B"
              autoCapitalize="none"
            />
            <Text style={styles.label}>Device Name</Text>
            <TextInput
              style={styles.input}
              value={deviceName}
              onChangeText={setDeviceName}
              placeholder="e.g. Swaraj's Phone"
              placeholderTextColor="#64748B"
            />
            <TouchableOpacity style={styles.btnPrimary} onPress={handleCreateRoom}>
              <Text style={styles.btnText}>Create Room as Host</Text>
            </TouchableOpacity>

            <View style={styles.divider} />

            <Text style={styles.label}>Join Existing Room (4-Letter Code)</Text>
            <TextInput
              style={[styles.input, { letterSpacing: 4 }]}
              value={roomCodeInput}
              onChangeText={(t) => setRoomCodeInput(t.toUpperCase())}
              placeholder="ABCD"
              placeholderTextColor="#64748B"
              autoCapitalize="characters"
              maxLength={8}
            />
            <TouchableOpacity
              style={styles.btnSecondary}
              onPress={() => {
                if (roomCodeInput.trim().length < 4) {
                  setErrorBanner({
                    title: 'Enter a 4-letter room code',
                    message: 'Ask the host for the code displayed at the top of their screen.',
                  });
                  return;
                }
                connectToRoom(roomCodeInput.trim(), false);
              }}
            >
              <Text style={styles.btnText}>Join as Synced Speaker</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <>
            <View style={styles.panel}>
              <View style={styles.rowBetween}>
                <Text style={styles.sectionTitle}>Room {snapshot.roomCode}</Text>
                <View style={styles.row}>
                  <TouchableOpacity style={styles.btnPrimarySm} onPress={shareToLaptop}>
                    <Text style={styles.btnText}>Share to Laptop</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.btnGhostSm} onPress={() => setPocketMode(true)}>
                    <Text style={styles.btnGhostText}>Pocket</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.btnGhostSm} onPress={cleanupRoom}>
                    <Text style={styles.btnGhostText}>Leave</Text>
                  </TouchableOpacity>
                </View>
              </View>

              <Text style={styles.trackTitle}>
                {snapshot.playback.live.active
                  ? 'Live Host Audio Broadcast'
                  : snapshot.playback.track
                  ? snapshot.playback.track.title
                  : 'Ready to broadcast'}
              </Text>
              <Text style={styles.muted}>
                Mode: {snapshot.playback.mode.toUpperCase()} · Status: {snapshot.playback.status}
              </Text>

              {isHost ? (
                <View style={styles.stack}>
                  <View style={styles.modeTabs}>
                    <TouchableOpacity
                      style={[styles.modeTab, hostTab === 'live' && styles.modeTabActive]}
                      onPress={() => setHostTab('live')}
                    >
                      <Text style={styles.btnText}>Live Phone Audio</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.modeTab, hostTab === 'track' && styles.modeTabActive]}
                      onPress={() => setHostTab('track')}
                    >
                      <Text style={styles.btnText}>Track Link Mode</Text>
                    </TouchableOpacity>
                  </View>

                  {hostTab === 'live' ? (
                    <View style={styles.stack}>
                      {!isBroadcastingLive ? (
                        <TouchableOpacity style={styles.btnTeal} onPress={startAndroidLiveBroadcast}>
                          <Text style={styles.btnText}>Broadcast Phone Audio (Non-DRM Apps)</Text>
                        </TouchableOpacity>
                      ) : (
                        <TouchableOpacity style={styles.btnDanger} onPress={stopLiveBroadcast}>
                          <Text style={styles.btnText}>Stop Live Broadcast</Text>
                        </TouchableOpacity>
                      )}
                      <View style={styles.row}>
                        <TouchableOpacity
                          style={hostDjMuted ? styles.btnPrimarySm : styles.btnGhostSm}
                          onPress={() => {
                            const next = !hostDjMuted;
                            setHostDjMuted(next);
                            sendWS({ type: 'host_set_dj_mute', muted: next });
                          }}
                        >
                          <Text style={hostDjMuted ? styles.btnText : styles.btnGhostText}>
                            Host DJ Mode: {hostDjMuted ? 'ON' : 'OFF'}
                          </Text>
                        </TouchableOpacity>
                        <TouchableOpacity style={styles.btnGhostSm} onPress={() => sendWS({ type: 'host_trigger_chirp' })}>
                          <Text style={styles.btnGhostText}>0.2s Chirp</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          style={styles.btnGhostSm}
                          onPress={() => sendWS({ type: 'host_lock_room', locked: !snapshot.locked })}
                        >
                          <Text style={styles.btnGhostText}>{snapshot.locked ? 'Unlock' : 'Lock'}</Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  ) : (
                    <View style={styles.stack}>
                      <TextInput
                        style={styles.input}
                        value={trackUrlInput}
                        onChangeText={setTrackUrlInput}
                        placeholder="Direct MP3 / WAV audio URL"
                        placeholderTextColor="#64748B"
                        autoCapitalize="none"
                      />
                      <View style={styles.row}>
                        <TouchableOpacity
                          style={styles.btnSecondarySm}
                          onPress={() => {
                            if (!trackUrlInput.trim()) return;
                            const title = decodeURIComponent(trackUrlInput.split('/').pop() || 'Track').slice(0, 50);
                            sendWS({
                              type: 'host_load_track',
                              track: { id: `${Date.now()}`, title, url: trackUrlInput.trim() },
                              fadeInMs,
                              fadeOutMs,
                            });
                          }}
                        >
                          <Text style={styles.btnText}>Load Track</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          style={styles.btnPrimarySm}
                          onPress={() => sendWS({ type: 'host_play', leadMs: 1500, fadeInMs })}
                        >
                          <Text style={styles.btnText}>Play (Fade-In)</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          style={styles.btnSecondarySm}
                          onPress={() => sendWS({ type: 'host_pause', fadeOutMs })}
                        >
                          <Text style={styles.btnText}>Pause (Fade-Out)</Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  )}
                </View>
              ) : (
                <View style={styles.stack}>
                  <View style={styles.row}>
                    <TouchableOpacity
                      style={styles.btnSecondarySm}
                      onPress={() => sendWS({ type: 'set_self_mute', muted: !me?.muted, reason: 'self' })}
                    >
                      <Text style={styles.btnText}>{me?.muted ? 'Unmute Me' : 'Mute Me'}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.btnGhostSm}
                      onPress={() => {
                        sendWS({ type: 'set_self_mute', muted: true, reason: 'self', durationMs: 5 * 60 * 1000 });
                        showToast('Muted your speaker for 5 minutes');
                      }}
                    >
                      <Text style={styles.btnGhostText}>Mute 5 min</Text>
                    </TouchableOpacity>
                  </View>
                  <Text style={styles.label}>Suggest Track to Host</Text>
                  <TextInput
                    style={styles.input}
                    value={suggestTitle}
                    onChangeText={setSuggestTitle}
                    placeholder="Track title"
                    placeholderTextColor="#64748B"
                  />
                  <TextInput
                    style={styles.input}
                    value={suggestUrl}
                    onChangeText={setSuggestUrl}
                    placeholder="Direct audio URL"
                    placeholderTextColor="#64748B"
                    autoCapitalize="none"
                  />
                  <TouchableOpacity
                    style={styles.btnSecondarySm}
                    onPress={() => {
                      if (!suggestTitle.trim() || !suggestUrl.trim()) return;
                      sendWS({ type: 'suggest_track', track: { title: suggestTitle.trim(), url: suggestUrl.trim() } });
                      setSuggestTitle('');
                      setSuggestUrl('');
                      showToast('Suggestion sent to host');
                    }}
                  >
                    <Text style={styles.btnText}>Send DJ Suggestion</Text>
                  </TouchableOpacity>
                </View>
              )}

              <View style={styles.divider} />
              <View style={styles.rowBetween}>
                <Text style={styles.label}>Speaker Delay Trim: {localOffsetMs > 0 ? `+${localOffsetMs}` : localOffsetMs} ms</Text>
                <View style={styles.row}>
                  <TouchableOpacity style={styles.btnGhostSm} onPress={() => adjustOffset(-5)}>
                    <Text style={styles.btnGhostText}>-5 ms</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.btnGhostSm} onPress={() => adjustOffset(5)}>
                    <Text style={styles.btnGhostText}>+5 ms</Text>
                  </TouchableOpacity>
                </View>
              </View>
            </View>

            <View style={styles.panel}>
              <Text style={styles.sectionTitle}>Connected Devices ({snapshot.devices.length})</Text>
              {snapshot.devices.map((d) => (
                <View key={d.id} style={styles.deviceCard}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.deviceName}>
                      {d.name} {d.id === deviceIdRef.current ? '(You)' : ''} {d.role === 'host' ? '· Host' : ''}
                    </Text>
                    <Text style={styles.muted}>
                      {d.platform.toUpperCase()} · {d.stereoZone.toUpperCase()}
                      {d.rttMs !== null ? ` · ${d.rttMs}ms` : ''}
                      {d.isRelayNode ? ' · RELAY' : ''}
                      {d.muted ? ' · MUTED' : ''}
                    </Text>
                  </View>

                  {isHost && (
                    <View style={[styles.row, { marginTop: 8 }]}>
                      {(['stereo', 'left', 'right', 'mono'] as StereoZone[]).map((z) => (
                        <TouchableOpacity
                          key={z}
                          style={d.stereoZone === z ? styles.btnPrimarySm : styles.btnGhostSm}
                          onPress={() => sendWS({ type: 'host_set_stereo_zone', targetId: d.id, zone: z })}
                        >
                          <Text style={d.stereoZone === z ? styles.btnText : styles.btnGhostText}>
                            {z.toUpperCase()}
                          </Text>
                        </TouchableOpacity>
                      ))}

                      <TouchableOpacity
                        style={styles.btnSecondarySm}
                        onPress={() => sendWS({ type: 'host_mute_device', targetId: d.id, muted: !d.muted })}
                      >
                        <Text style={styles.btnText}>{d.muted ? 'Unmute' : 'Mute'}</Text>
                      </TouchableOpacity>

                      {!d.muted && (
                        <TouchableOpacity
                          style={styles.btnGhostSm}
                          onPress={() =>
                            sendWS({
                              type: 'host_mute_device',
                              targetId: d.id,
                              muted: true,
                              durationMs: 5 * 60 * 1000,
                            })
                          }
                        >
                          <Text style={styles.btnGhostText}>Mute 5m</Text>
                        </TouchableOpacity>
                      )}

                      {d.id !== deviceIdRef.current && (
                        <>
                          <TouchableOpacity
                            style={styles.btnSecondarySm}
                            onPress={() =>
                              Alert.alert(
                                'Transfer Host Role',
                                `Make ${d.name} the new host?`,
                                [
                                  { text: 'Cancel', style: 'cancel' },
                                  { text: 'Make Host', onPress: () => sendWS({ type: 'host_transfer', targetId: d.id }) },
                                ]
                              )
                            }
                          >
                            <Text style={styles.btnText}>Make Host</Text>
                          </TouchableOpacity>

                          <TouchableOpacity
                            style={styles.btnDangerSm}
                            onPress={() =>
                              sendWS({ type: 'host_disconnect_device', targetId: d.id, blockRejoin: false })
                            }
                          >
                            <Text style={styles.btnText}>Disconnect</Text>
                          </TouchableOpacity>
                        </>
                      )}
                    </View>
                  )}
                </View>
              ))}
            </View>
          </>
        )}

        {toast && (
          <View style={styles.toast}>
            <Text style={styles.toastText}>{toast}</Text>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#0B1120' },
  container: { padding: 16, paddingBottom: 60 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 },
  brand: { color: '#F8FAFC', fontSize: 22, fontWeight: '700' },
  pillRow: { flexDirection: 'row', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
  pill: { color: '#94A3B8', fontSize: 11, borderWidth: 1, borderColor: '#334155', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 99 },
  pillLive: { color: '#14B8A6', fontSize: 11, borderWidth: 1, borderColor: '#14B8A6', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 99 },
  pillOnAir: { color: '#FCA5A5', fontSize: 11, borderWidth: 1, borderColor: '#EF4444', backgroundColor: '#2B1117', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 99 },
  helpBtn: { width: 26, height: 26, borderRadius: 13, borderWidth: 1, borderColor: '#334155', alignItems: 'center', justifyContent: 'center' },
  helpBtnText: { color: '#94A3B8', fontWeight: '700', fontSize: 13 },
  banner: { padding: 14, borderRadius: 12, borderWidth: 1, borderColor: '#334155', backgroundColor: '#111827', marginBottom: 14, gap: 6 },
  bannerInfo: { borderLeftWidth: 4, borderLeftColor: '#3B82F6' },
  bannerError: { borderLeftWidth: 4, borderLeftColor: '#EF4444', backgroundColor: '#1F1218' },
  bannerWarn: { borderLeftWidth: 4, borderLeftColor: '#F59E0B', backgroundColor: '#1E1A10' },
  bannerTitle: { color: '#F8FAFC', fontWeight: '700', fontSize: 14 },
  bannerBody: { color: '#94A3B8', fontSize: 13 },
  bannerTip: { color: '#CBD5E1', fontSize: 12 },
  panel: { backgroundColor: '#111827', borderRadius: 14, borderWidth: 1, borderColor: '#334155', padding: 16, marginBottom: 16, gap: 10 },
  sectionTitle: { color: '#F8FAFC', fontSize: 16, fontWeight: '700' },
  trackTitle: { color: '#F8FAFC', fontSize: 17, fontWeight: '600', marginTop: 4 },
  label: { color: '#94A3B8', fontSize: 12 },
  muted: { color: '#94A3B8', fontSize: 12 },
  input: { backgroundColor: '#0B1120', borderWidth: 1, borderColor: '#334155', borderRadius: 8, padding: 10, color: '#F8FAFC', fontSize: 14 },
  modeTabs: { flexDirection: 'row', gap: 6, backgroundColor: '#0B1120', padding: 4, borderRadius: 10, borderWidth: 1, borderColor: '#334155' },
  modeTab: { flex: 1, paddingVertical: 8, borderRadius: 7, alignItems: 'center' },
  modeTabActive: { backgroundColor: '#1E293B' },
  row: { flexDirection: 'row', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  stack: { gap: 10, marginTop: 6 },
  divider: { height: 1, backgroundColor: '#334155', marginVertical: 10 },
  btnPrimary: { backgroundColor: '#3B82F6', padding: 12, borderRadius: 8, alignItems: 'center' },
  btnTeal: { backgroundColor: '#0F766E', borderWidth: 1, borderColor: '#14B8A6', padding: 12, borderRadius: 8, alignItems: 'center' },
  btnDanger: { backgroundColor: '#7F1D1D', borderWidth: 1, borderColor: '#EF4444', padding: 12, borderRadius: 8, alignItems: 'center' },
  btnSecondary: { backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#334155', padding: 12, borderRadius: 8, alignItems: 'center' },
  btnPrimarySm: { backgroundColor: '#3B82F6', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  btnSecondarySm: { backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#334155', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  btnDangerSm: { backgroundColor: '#7F1D1D', borderWidth: 1, borderColor: '#EF4444', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  btnGhostSm: { borderWidth: 1, borderColor: '#334155', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  btnText: { color: '#FFFFFF', fontWeight: '600', fontSize: 12 },
  btnGhostText: { color: '#94A3B8', fontWeight: '600', fontSize: 12 },
  deviceCard: { backgroundColor: '#0B1120', borderWidth: 1, borderColor: '#334155', borderRadius: 10, padding: 12 },
  deviceName: { color: '#F8FAFC', fontWeight: '600', fontSize: 14 },
  toast: { marginTop: 8, alignSelf: 'center', backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#334155', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 99 },
  toastText: { color: '#F8FAFC', fontSize: 13 },
  pocketScreen: { flex: 1, backgroundColor: '#000000', alignItems: 'center', justifyContent: 'center', padding: 24 },
  pocketText: { color: '#475569', fontSize: 15, fontWeight: '600' },
  pocketSub: { color: '#334155', fontSize: 13, marginTop: 6 },
});
