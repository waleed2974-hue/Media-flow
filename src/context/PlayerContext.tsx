import React, { createContext, useContext, useState, useRef, useEffect, useCallback } from 'react';
import { MediaItem } from '../types/media';
import { HistoryItem, PlaybackMode, RepeatMode } from '../types/player';
import { storage } from '../utils/storage';

declare global {
  interface Window {
    YT: any;
    onYouTubeIframeAPIReady: () => void;
  }
}

interface PlayerContextType {
  currentMedia: MediaItem | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  isMuted: boolean;
  playbackMode: PlaybackMode;
  isExpanded: boolean;
  repeatMode: RepeatMode;
  isShuffled: boolean;
  isLoading: boolean;
  error: string | null;
  playbackRate: number;
  queue: MediaItem[];
  queueIndex: number;
  history: HistoryItem[];
  // Controls
  playMedia: (item: MediaItem, mode?: PlaybackMode) => void;
  togglePlayPause: () => void;
  pause: () => void;
  resume: () => void;
  seekTo: (seconds: number) => void;
  setVolume: (vol: number) => void;
  toggleMute: () => void;
  setPlaybackMode: (mode: PlaybackMode) => void;
  setExpanded: (expanded: boolean) => void;
  nextTrack: () => void;
  prevTrack: () => void;
  addToQueue: (item: MediaItem) => void;
  playNextInQueue: (item: MediaItem) => void;
  removeFromQueue: (index: number) => void;
  clearQueue: () => void;
  toggleShuffle: () => void;
  toggleRepeat: () => void;
  setPlaybackRate: (rate: number) => void;
  clearHistory: () => void;
  // YouTube element anchor ref
  ytContainerRef: React.RefObject<HTMLDivElement | null>;
}

const PlayerContext = createContext<PlayerContextType | null>(null);

export const PlayerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentMedia, setCurrentMedia] = useState<MediaItem | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolumeState] = useState(0.85);
  const [isMuted, setIsMuted] = useState(false);
  const [playbackMode, setPlaybackModeState] = useState<PlaybackMode>('video');
  const [isExpanded, setIsExpanded] = useState(false);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('off');
  const [isShuffled, setIsShuffled] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [playbackRate, setPlaybackRateState] = useState(1);

  const [queue, setQueue] = useState<MediaItem[]>([]);
  const [queueIndex, setQueueIndex] = useState<number>(-1);
  const [history, setHistory] = useState<HistoryItem[]>([]);

  // Player references
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const ytPlayerRef = useRef<any>(null);
  const ytContainerRef = useRef<HTMLDivElement | null>(null);
  const timeUpdateIntervalRef = useRef<any>(null);
  const isYtApiReadyRef = useRef<boolean>(false);
  const currentMediaRef = useRef<MediaItem | null>(null);
  const handleTrackEndedRef = useRef<() => void>(() => {});
  // Ordered list of audio sources for the current item and which one is active.
  const audioSourcesRef = useRef<string[]>([]);
  const audioSourceIndexRef = useRef<number>(0);
  // True while the user intends media to be playing (used to recover from
  // browser-initiated pauses when the tab is hidden / screen is locked).
  const wantsPlaybackRef = useRef<boolean>(false);
  const bgResumeAttemptsRef = useRef<number>(0);
  // Latest control functions, used by long-lived callbacks (Media Session, YT events).
  const controlsRef = useRef<{
    resume: () => void;
    pause: () => void;
    nextTrack: () => void;
    prevTrack: () => void;
    seekTo: (s: number) => void;
  } | null>(null);

  // Sync ref with state
  useEffect(() => {
    currentMediaRef.current = currentMedia;
  }, [currentMedia]);

  // Load history from storage on mount
  useEffect(() => {
    setHistory(storage.getHistory());
  }, []);

  // Initialize Audio element with fallback support
  useEffect(() => {
    const audio = new Audio();
    audio.preload = 'auto';
    // Attach to the DOM and mark inline: mobile browsers (esp. iOS Safari) are
    // more reliable about keeping an attached media element alive in background.
    audio.setAttribute('playsinline', '');
    audio.setAttribute('webkit-playsinline', '');
    audio.setAttribute('aria-hidden', 'true');
    audio.style.display = 'none';
    document.body.appendChild(audio);
    audioRef.current = audio;

    audio.onwaiting = () => setIsLoading(true);
    audio.oncanplay = () => setIsLoading(false);
    audio.onplay = () => {
      setIsPlaying(true);
      setIsLoading(false);
      setError(null);
    };
    audio.onpause = () => setIsPlaying(false);
    audio.onended = () => handleTrackEndedRef.current();
    audio.ontimeupdate = () => {
      if (audio.currentTime) {
        setCurrentTime(audio.currentTime);
      }
    };
    audio.onloadedmetadata = () => {
      if (audio.duration && !isNaN(audio.duration)) {
        setDuration(audio.duration);
      }
    };
    audio.onerror = () => {
      if (!audio.getAttribute('src')) return; // src cleared intentionally
      // Auto-fallback to the next candidate source (direct URL <-> proxy)
      const sources = audioSourcesRef.current;
      const nextIdx = audioSourceIndexRef.current + 1;
      if (nextIdx < sources.length) {
        console.log('Retrying audio playback with fallback source...');
        audioSourceIndexRef.current = nextIdx;
        const resumeAt = audio.currentTime || 0;
        audio.src = sources[nextIdx];
        audio.load();
        if (resumeAt > 0) {
          audio.addEventListener('loadedmetadata', () => { audio.currentTime = resumeAt; }, { once: true });
        }
        audio
          .play()
          .then(() => {
            setIsPlaying(true);
            setIsLoading(false);
          })
          .catch((err) => {
            console.warn('Fallback direct playback rejected:', err);
            setIsLoading(false);
            setIsPlaying(false);
            setError('Media file is unavailable or unsupported by your browser.');
          });
        return;
      }

      setIsLoading(false);
      setIsPlaying(false);
      setError('Direct audio stream failed to load or requires authorization.');
    };

    return () => {
      audio.pause();
      audio.removeAttribute('src');
      audio.remove();
    };
  }, []);

  // Initialize YouTube Iframe API
  useEffect(() => {
    if (window.YT && window.YT.Player) {
      isYtApiReadyRef.current = true;
      return;
    }

    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    const firstScriptTag = document.getElementsByTagName('script')[0];
    firstScriptTag?.parentNode?.insertBefore(tag, firstScriptTag);

    window.onYouTubeIframeAPIReady = () => {
      isYtApiReadyRef.current = true;
    };
  }, []);

  // Stop polling interval on unmount
  useEffect(() => {
    return () => {
      if (timeUpdateIntervalRef.current) {
        clearInterval(timeUpdateIntervalRef.current);
      }
    };
  }, []);

  // Handle track ending logic (repeat one, next in queue, repeat all)
  const handleTrackEnded = useCallback(() => {
    if (repeatMode === 'one') {
      seekTo(0);
      resume();
      return;
    }

    if (queueIndex < queue.length - 1) {
      const nextIdx = queueIndex + 1;
      setQueueIndex(nextIdx);
      const nextItem = queue[nextIdx];
      playMedia(nextItem, playbackMode);
    } else if (repeatMode === 'all' && queue.length > 0) {
      setQueueIndex(0);
      playMedia(queue[0], playbackMode);
    } else {
      wantsPlaybackRef.current = false;
      setIsPlaying(false);
    }
  }, [repeatMode, queueIndex, queue, playbackMode]);

  // Keep the ended-handler ref current so audio/YouTube "ended" events
  // (which fire while the screen is locked) advance to the next track.
  useEffect(() => {
    handleTrackEndedRef.current = handleTrackEnded;
  }, [handleTrackEnded]);

  // Unified Play Media
  const playMedia = useCallback(
    (item: MediaItem, requestedMode?: PlaybackMode) => {
      setError(null);
      setIsLoading(true);
      setCurrentTime(0);
      setCurrentMedia(item);
      currentMediaRef.current = item;
      wantsPlaybackRef.current = true;
      bgResumeAttemptsRef.current = 0;

      // Determine appropriate playback mode
      let activeMode: PlaybackMode = requestedMode || playbackMode;
      if (!item.playbackCapabilities.includes('video') && activeMode === 'video') {
        activeMode = 'audio';
      }
      setPlaybackModeState(activeMode);

      // Record to history
      const updatedHistory = storage.addHistory(item, 0);
      setHistory(updatedHistory);

      // Add to queue if not present
      setQueue((prev) => {
        const existingIdx = prev.findIndex((q) => q.id === item.id);
        if (existingIdx !== -1) {
          setQueueIndex(existingIdx);
          return prev;
        } else {
          const newQueue = [...prev, item];
          setQueueIndex(newQueue.length - 1);
          return newQueue;
        }
      });

      // Provider-specific playback setup
      if (item.provider === 'youtube') {
        // Pause any active HTML5 audio
        if (audioRef.current) {
          audioRef.current.pause();
          audioRef.current.removeAttribute('src');
          audioRef.current.load();
        }

        // Set duration if known
        if (item.duration) {
          setDuration(item.duration);
        }

        // Initialize or update YouTube Player
        const initYT = () => {
          if (!window.YT || !window.YT.Player) {
            setTimeout(initYT, 200);
            return;
          }

          if (ytPlayerRef.current) {
            try {
              ytPlayerRef.current.loadVideoById(item.rawId);
              ytPlayerRef.current.playVideo();
              setIsPlaying(true);
              setIsLoading(false);
            } catch {
              // Recreate player if crashed
              createNewYTPlayer(item.rawId);
            }
          } else {
            createNewYTPlayer(item.rawId);
          }
        };

        const createNewYTPlayer = (videoId: string) => {
          const container = document.getElementById('mediaflow-yt-player');
          if (!container) {
            setTimeout(() => createNewYTPlayer(videoId), 200);
            return;
          }

          ytPlayerRef.current = new window.YT.Player('mediaflow-yt-player', {
            videoId: videoId,
            playerVars: {
              autoplay: 1,
              controls: 1,
              modestbranding: 1,
              rel: 0,
              enablejsapi: 1,
              origin: window.location.origin,
            },
            events: {
              onReady: (event: any) => {
                event.target.setVolume(isMuted ? 0 : volume * 100);
                event.target.playVideo();
                setIsLoading(false);
                setIsPlaying(true);
                const d = event.target.getDuration();
                if (d && !isNaN(d)) setDuration(d);
              },
              onStateChange: (event: any) => {
                // 1 = playing, 2 = paused, 0 = ended, 3 = buffering
                if (event.data === 1) {
                  bgResumeAttemptsRef.current = 0;
                  setIsPlaying(true);
                  setIsLoading(false);
                  const d = ytPlayerRef.current?.getDuration();
                  if (d && !isNaN(d)) setDuration(d);

                  // Start time sync polling
                  if (timeUpdateIntervalRef.current) clearInterval(timeUpdateIntervalRef.current);
                  timeUpdateIntervalRef.current = setInterval(() => {
                    if (ytPlayerRef.current?.getCurrentTime) {
                      const t = ytPlayerRef.current.getCurrentTime();
                      if (t !== undefined && !isNaN(t)) {
                        setCurrentTime(t);
                      }
                    }
                  }, 400);
                } else if (event.data === 2) {
                  // Mobile browsers pause embedded iframes when the tab is hidden or
                  // the screen locks. If the user didn't pause, try to resume.
                  if (document.hidden && wantsPlaybackRef.current && bgResumeAttemptsRef.current < 3) {
                    bgResumeAttemptsRef.current += 1;
                    setTimeout(() => {
                      try {
                        ytPlayerRef.current?.playVideo?.();
                      } catch {}
                    }, 150);
                    return;
                  }
                  setIsPlaying(false);
                  if (timeUpdateIntervalRef.current) clearInterval(timeUpdateIntervalRef.current);
                } else if (event.data === 0) {
                  setIsPlaying(false);
                  if (timeUpdateIntervalRef.current) clearInterval(timeUpdateIntervalRef.current);
                  handleTrackEndedRef.current();
                } else if (event.data === 3) {
                  setIsLoading(true);
                }
              },
              onError: (e: any) => {
                setIsLoading(false);
                setIsPlaying(false);
                setError(
                  `YouTube video cannot be embedded (code ${e.data}). Content may be age-restricted or restricted by creator.`
                );
              },
            },
          });
        };

        initYT();
      } else {
        // Direct audio / video provider (Internet Archive / Wikimedia / Direct)
        if (ytPlayerRef.current?.pauseVideo) {
          try {
            ytPlayerRef.current.pauseVideo();
          } catch {}
        }
        if (timeUpdateIntervalRef.current) clearInterval(timeUpdateIntervalRef.current);

        if (item.duration) {
          setDuration(item.duration);
        }

        // Prefer the original HTTPS file URL: the browser streams it directly with
        // range requests, so playback keeps going while the screen is locked.
        // The /api/stream proxy runs as a Vercel serverless function with an
        // execution time limit, which cuts long tracks off mid-play (especially
        // in background, when the browser fetches more data later). Keep it as
        // a fallback for non-HTTPS / blocked sources.
        const candidates: string[] = [];
        const direct = item.directDownloadUrl;
        const directIsSafe =
          !!direct && (direct.startsWith('https://') || window.location.protocol === 'http:');
        if (directIsSafe && direct) candidates.push(direct);
        if (item.authorizedAudioUrl) candidates.push(item.authorizedAudioUrl);
        if (direct && !candidates.includes(direct)) candidates.push(direct);
        audioSourcesRef.current = candidates;
        audioSourceIndexRef.current = 0;
        const audioSrc = candidates[0];

        if (audioRef.current && audioSrc) {
          const audio = audioRef.current;
          audio.src = audioSrc;
          audio.volume = volume;
          audio.muted = isMuted;
          audio.playbackRate = playbackRate;
          audio
            .play()
            .then(() => {
              setIsPlaying(true);
              setIsLoading(false);
            })
            .catch((err) => {
              console.warn('Direct audio play rejected:', err);
              if (err?.name === 'NotAllowedError') {
                wantsPlaybackRef.current = false;
                setIsLoading(false);
                setError('Autoplay was prevented by browser. Click Play to listen.');
              }
              // Other errors (e.g. source failures) are handled by audio.onerror fallback.
            });
        } else if (item.authorizedVideoUrl) {
          // Direct video playback
          setIsPlaying(true);
          setIsLoading(false);
        } else {
          setIsLoading(false);
          setError('No direct audio or video stream URL available for this item.');
        }
      }
    },
    [playbackMode, volume, isMuted, playbackRate, handleTrackEnded]
  );

  const pause = () => {
    wantsPlaybackRef.current = false;
    if (currentMediaRef.current?.provider === 'youtube') {
      ytPlayerRef.current?.pauseVideo?.();
    } else {
      audioRef.current?.pause();
    }
    setIsPlaying(false);
  };

  const resume = () => {
    wantsPlaybackRef.current = true;
    bgResumeAttemptsRef.current = 0;
    if (currentMediaRef.current?.provider === 'youtube') {
      ytPlayerRef.current?.playVideo?.();
    } else {
      audioRef.current?.play()?.catch(console.warn);
    }
    setIsPlaying(true);
  };

  const togglePlayPause = () => {
    if (!currentMedia) return;
    if (isPlaying) pause();
    else resume();
  };

  const seekTo = (seconds: number) => {
    setCurrentTime(seconds);
    if (currentMediaRef.current?.provider === 'youtube') {
      if (ytPlayerRef.current?.seekTo) {
        ytPlayerRef.current.seekTo(seconds, true);
      }
    } else if (audioRef.current) {
      audioRef.current.currentTime = seconds;
    }
  };

  const setVolume = (vol: number) => {
    const clamped = Math.max(0, Math.min(1, vol));
    setVolumeState(clamped);
    setIsMuted(clamped === 0);

    if (audioRef.current) {
      audioRef.current.volume = clamped;
    }
    if (ytPlayerRef.current?.setVolume) {
      ytPlayerRef.current.setVolume(clamped * 100);
      if (clamped > 0 && ytPlayerRef.current.isMuted?.()) {
        ytPlayerRef.current.unMute();
      }
    }
  };

  const toggleMute = () => {
    const newMuted = !isMuted;
    setIsMuted(newMuted);

    if (audioRef.current) {
      audioRef.current.muted = newMuted;
    }
    if (ytPlayerRef.current) {
      if (newMuted) {
        ytPlayerRef.current.mute?.();
      } else {
        ytPlayerRef.current.unMute?.();
        ytPlayerRef.current.setVolume?.(volume * 100);
      }
    }
  };

  const setPlaybackMode = (mode: PlaybackMode) => {
    setPlaybackModeState(mode);
  };

  const setExpanded = (expanded: boolean) => {
    setIsExpanded(expanded);
  };

  const nextTrack = () => {
    if (queue.length === 0) return;
    let nextIdx: number;
    if (isShuffled) {
      nextIdx = Math.floor(Math.random() * queue.length);
    } else {
      nextIdx = queueIndex + 1;
      if (nextIdx >= queue.length) {
        nextIdx = repeatMode === 'all' ? 0 : queueIndex;
      }
    }

    if (nextIdx !== queueIndex && nextIdx < queue.length) {
      setQueueIndex(nextIdx);
      playMedia(queue[nextIdx], playbackMode);
    }
  };

  const prevTrack = () => {
    if (currentTime > 4) {
      seekTo(0);
      return;
    }
    if (queueIndex > 0) {
      const prevIdx = queueIndex - 1;
      setQueueIndex(prevIdx);
      playMedia(queue[prevIdx], playbackMode);
    } else {
      seekTo(0);
    }
  };

  const addToQueue = (item: MediaItem) => {
    setQueue((prev) => [...prev, item]);
  };

  const playNextInQueue = (item: MediaItem) => {
    setQueue((prev) => {
      const copy = [...prev];
      copy.splice(queueIndex + 1, 0, item);
      return copy;
    });
  };

  const removeFromQueue = (index: number) => {
    setQueue((prev) => {
      const updated = prev.filter((_, i) => i !== index);
      if (index === queueIndex) {
        if (updated.length > 0) {
          const nextIdx = Math.min(index, updated.length - 1);
          setQueueIndex(nextIdx);
          playMedia(updated[nextIdx], playbackMode);
        } else {
          setQueueIndex(-1);
          pause();
          setCurrentMedia(null);
        }
      } else if (index < queueIndex) {
        setQueueIndex((idx) => idx - 1);
      }
      return updated;
    });
  };

  const clearQueue = () => {
    if (currentMedia) {
      setQueue([currentMedia]);
      setQueueIndex(0);
    } else {
      setQueue([]);
      setQueueIndex(-1);
    }
  };

  const toggleShuffle = () => {
    setIsShuffled((prev) => !prev);
  };

  const toggleRepeat = () => {
    setRepeatMode((prev) => {
      if (prev === 'off') return 'all';
      if (prev === 'all') return 'one';
      return 'off';
    });
  };

  const setPlaybackRate = (rate: number) => {
    setPlaybackRateState(rate);
    if (audioRef.current) {
      audioRef.current.playbackRate = rate;
    }
    if (ytPlayerRef.current?.setPlaybackRate) {
      ytPlayerRef.current.setPlaybackRate(rate);
    }
  };

  const clearHistory = () => {
    storage.clearHistory();
    setHistory([]);
  };

  // Always expose the latest controls to long-lived callbacks.
  controlsRef.current = { resume, pause, nextTrack, prevTrack, seekTo };

  const getActualPosition = (): number => {
    if (currentMediaRef.current?.provider === 'youtube') {
      const t = ytPlayerRef.current?.getCurrentTime?.();
      return typeof t === 'number' && !isNaN(t) ? t : 0;
    }
    return audioRef.current?.currentTime || 0;
  };

  // ---------------------------------------------------------------------------
  // Media Session API: lock-screen / notification controls. Registering a media
  // session is what lets mobile OSes treat the page as an active media player
  // and keep it running while the screen is locked or the browser minimized.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => controlsRef.current?.resume()],
      ['pause', () => controlsRef.current?.pause()],
      ['stop', () => controlsRef.current?.pause()],
      ['nexttrack', () => controlsRef.current?.nextTrack()],
      ['previoustrack', () => controlsRef.current?.prevTrack()],
      [
        'seekbackward',
        (d) => controlsRef.current?.seekTo(Math.max(0, getActualPosition() - (d.seekOffset || 10))),
      ],
      ['seekforward', (d) => controlsRef.current?.seekTo(getActualPosition() + (d.seekOffset || 10))],
      [
        'seekto',
        (d) => {
          if (typeof d.seekTime === 'number') controlsRef.current?.seekTo(d.seekTime);
        },
      ],
    ];
    for (const [action, handler] of handlers) {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Action not supported by this browser
      }
    }
    return () => {
      for (const [action] of handlers) {
        try {
          ms.setActionHandler(action, null);
        } catch {}
      }
    };
  }, []);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    if (!currentMedia) {
      navigator.mediaSession.metadata = null;
      return;
    }
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentMedia.title,
        artist: currentMedia.creator,
        album: currentMedia.providerName,
        artwork: currentMedia.thumbnail
          ? [
              { src: currentMedia.thumbnail, sizes: '512x512' },
              { src: currentMedia.thumbnail, sizes: '256x256' },
            ]
          : [],
      });
    } catch {}
  }, [currentMedia]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState = currentMedia ? (isPlaying ? 'playing' : 'paused') : 'none';
  }, [isPlaying, currentMedia]);

  // Keep the lock-screen progress bar accurate (updated on meaningful changes only).
  useEffect(() => {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    if (!currentMedia || !duration || !isFinite(duration)) return;
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: playbackRate || 1,
        position: Math.min(Math.max(0, getActualPosition()), duration),
      });
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentMedia, duration, playbackRate, isPlaying, Math.floor(currentTime / 10)]);

  // ---------------------------------------------------------------------------
  // Background / foreground transitions
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const onVisibilityChange = () => {
      const item = currentMediaRef.current;
      if (!item) return;

      if (document.hidden) {
        // Some mobile browsers pause embedded YouTube when the tab is hidden.
        // Nudge it to keep going if the user wanted playback.
        if (item.provider === 'youtube' && wantsPlaybackRef.current) {
          setTimeout(() => {
            try {
              const state = ytPlayerRef.current?.getPlayerState?.();
              if (state === 2 || state === -1 || state === 5) ytPlayerRef.current?.playVideo?.();
            } catch {}
          }, 300);
        }
        return;
      }

      // Back in foreground: re-sync UI with the real media state (timers and
      // React updates may have been throttled/suspended while hidden).
      bgResumeAttemptsRef.current = 0;
      if (item.provider === 'youtube') {
        try {
          const state = ytPlayerRef.current?.getPlayerState?.();
          if (state === 2 && wantsPlaybackRef.current) {
            ytPlayerRef.current?.playVideo?.();
          } else if (typeof state === 'number') {
            setIsPlaying(state === 1);
          }
          const t = ytPlayerRef.current?.getCurrentTime?.();
          if (typeof t === 'number' && !isNaN(t)) setCurrentTime(t);
        } catch {}
      } else if (audioRef.current) {
        const audio = audioRef.current;
        setIsPlaying(!audio.paused && !audio.ended);
        setCurrentTime(audio.currentTime || 0);
        if (audio.duration && isFinite(audio.duration)) setDuration(audio.duration);
      }
    };

    // pageshow handles iOS bfcache restores after the app was backgrounded.
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) onVisibilityChange();
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  return (
    <PlayerContext.Provider
      value={{
        currentMedia,
        isPlaying,
        currentTime,
        duration,
        volume,
        isMuted,
        playbackMode,
        isExpanded,
        repeatMode,
        isShuffled,
        isLoading,
        error,
        playbackRate,
        queue,
        queueIndex,
        history,
        playMedia,
        togglePlayPause,
        pause,
        resume,
        seekTo,
        setVolume,
        toggleMute,
        setPlaybackMode,
        setExpanded,
        nextTrack,
        prevTrack,
        addToQueue,
        playNextInQueue,
        removeFromQueue,
        clearQueue,
        toggleShuffle,
        toggleRepeat,
        setPlaybackRate,
        clearHistory,
        ytContainerRef,
      }}
    >
      {children}
    </PlayerContext.Provider>
  );
};

export const usePlayer = () => {
  const context = useContext(PlayerContext);
  if (!context) {
    throw new Error('usePlayer must be used within a PlayerProvider');
  }
  return context;
};
