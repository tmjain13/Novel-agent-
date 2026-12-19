import React, { useState, useEffect, useRef } from 'react';

export type SeasonMode = 'off' | 'auto' | 'spring' | 'summer' | 'monsoon' | 'autumn' | 'winter';
export type AtmosphereIntensity = 'light' | 'normal' | 'heavy';
export type HemisphereProfile = 'northern' | 'southern' | 'tropical';

interface Particle {
  id: number;
  x: number;
  y: number;
  size: number;
  speed: number;
  opacity: number;
  drift: number;
  delay: number;
  rotation?: number;
  color?: string;
}

export const AllSeasonAtmosphereOverlay: React.FC = () => {
  // Initialize default preferences for new users if not set
  const [mode, setMode] = useState<SeasonMode>(() => {
    try {
      const saved = localStorage.getItem('ai_novel_studio_season_mode');
      if (!saved) {
        localStorage.setItem('ai_novel_studio_season_mode', 'auto');
        localStorage.setItem('ai_novel_studio_atmosphere_intensity', 'light');
        localStorage.setItem('ai_novel_studio_hemisphere', 'northern');
        localStorage.setItem('ai_novel_studio_shake_enabled', 'true');
        localStorage.setItem('ai_novel_studio_atmosphere_effects', 'on');
        return 'auto';
      }
      return saved as SeasonMode;
    } catch {
      return 'auto';
    }
  });

  const [intensity, setIntensity] = useState<AtmosphereIntensity>(() => {
    try {
      return (localStorage.getItem('ai_novel_studio_atmosphere_intensity') as AtmosphereIntensity) || 'light';
    } catch {
      return 'light';
    }
  });

  const [hemisphere, setHemisphere] = useState<HemisphereProfile>(() => {
    try {
      return (localStorage.getItem('ai_novel_studio_hemisphere') as HemisphereProfile) || 'northern';
    } catch {
      return 'northern';
    }
  });

  const [shakeEnabled, setShakeEnabled] = useState<boolean>(() => {
    try {
      const s = localStorage.getItem('ai_novel_studio_shake_enabled');
      return s === null ? true : s === 'true';
    } catch {
      return true;
    }
  });

  const [isHidden, setIsHidden] = useState(false);
  const [isReducedMotion, setIsReducedMotion] = useState(false);
  const [lightningActive, setLightningActive] = useState(false);

  // 7-second preview state
  const [previewSeason, setPreviewSeason] = useState<SeasonMode | null>(null);
  const [previewActive, setPreviewActive] = useState(false);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Quick Season Selector modal state (triggered by double shake)
  const [quickSelectorOpen, setQuickSelectorOpen] = useState(false);

  // Shake detection refs
  const lastShakeTimeRef = useRef<number>(0);
  const shakeCountRef = useRef<number>(0);
  const lastXRef = useRef<number>(0);
  const lastYRef = useRef<number>(0);
  const lastZRef = useRef<number>(0);

  // Sync settings across components
  useEffect(() => {
    const handleSync = () => {
      try {
        const savedMode = (localStorage.getItem('ai_novel_studio_season_mode') as SeasonMode) || 'auto';
        const savedIntensity = (localStorage.getItem('ai_novel_studio_atmosphere_intensity') as AtmosphereIntensity) || 'light';
        const savedHemi = (localStorage.getItem('ai_novel_studio_hemisphere') as HemisphereProfile) || 'northern';
        const savedShake = localStorage.getItem('ai_novel_studio_shake_enabled') !== 'false';
        setMode(savedMode);
        setIntensity(savedIntensity);
        setHemisphere(savedHemi);
        setShakeEnabled(savedShake);
      } catch {
        // ignore
      }
    };

    window.addEventListener('storage', handleSync);
    window.addEventListener('season-settings-changed', handleSync as EventListener);
    window.addEventListener('trigger-season-preview', ((e: CustomEvent) => {
      if (e.detail) {
        startSevenSecondPreview(e.detail);
      }
    }) as EventListener);

    const handleVisibility = () => setIsHidden(document.hidden);
    document.addEventListener('visibilitychange', handleVisibility);

    const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    setIsReducedMotion(mediaQuery.matches);
    const handleMotion = (m: MediaQueryListEvent) => setIsReducedMotion(m.matches);
    mediaQuery.addEventListener('change', handleMotion);

    return () => {
      window.removeEventListener('storage', handleSync);
      window.removeEventListener('season-settings-changed', handleSync as EventListener);
      window.removeEventListener('trigger-season-preview', (() => {}) as EventListener);
      document.removeEventListener('visibilitychange', handleVisibility);
      mediaQuery.removeEventListener('change', handleMotion);
      if (previewTimerRef.current) clearTimeout(previewTimerRef.current);
    };
  }, []);

  // 7-second preview starter
  const startSevenSecondPreview = (seasonToPreview: SeasonMode) => {
    if (previewActive) return; // Prevent overlapping previews
    if (seasonToPreview === 'off' || seasonToPreview === 'auto') return;

    setPreviewSeason(seasonToPreview);
    setPreviewActive(true);

    if (previewTimerRef.current) clearTimeout(previewTimerRef.current);
    previewTimerRef.current = setTimeout(() => {
      setPreviewActive(false);
      setPreviewSeason(null);
    }, 7000);
  };

  // Device Motion Shake detection
  useEffect(() => {
    if (!shakeEnabled || isReducedMotion || typeof window === 'undefined' || typeof window.DeviceMotionEvent === 'undefined') {
      return;
    }

    const handleMotion = (e: DeviceMotionEvent) => {
      const acc = e.accelerationIncludingGravity;
      if (!acc) return;
      const x = acc.x || 0;
      const y = acc.y || 0;
      const z = acc.z || 0;

      const deltaX = Math.abs(x - lastXRef.current);
      const deltaY = Math.abs(y - lastYRef.current);
      const deltaZ = Math.abs(z - lastZRef.current);

      lastXRef.current = x;
      lastYRef.current = y;
      lastZRef.current = z;

      // Threshold for shake
      if ((deltaX + deltaY + deltaZ) > 18) {
        const now = Date.now();
        if (now - lastShakeTimeRef.current < 2500 && now - lastShakeTimeRef.current > 300) {
          // Cooldown check and double shake detection within 900ms
          if (now - lastShakeTimeRef.current < 900) {
            shakeCountRef.current += 1;
            if (shakeCountRef.current >= 2) {
              shakeCountRef.current = 0;
              lastShakeTimeRef.current = now;
              // Double shake -> Open Quick Season Selector
              setQuickSelectorOpen(true);
            }
          } else {
            shakeCountRef.current = 1;
          }
        } else if (now - lastShakeTimeRef.current > 3000) {
          shakeCountRef.current = 1;
          lastShakeTimeRef.current = now;

          // Single shake -> 7-second preview of current resolved season
          const currentResolved = resolveCurrentSeason();
          startSevenSecondPreview(currentResolved);
        }
      }
    };

    window.addEventListener('devicemotion', handleMotion);
    return () => {
      window.removeEventListener('devicemotion', handleMotion);
    };
  }, [shakeEnabled, isReducedMotion, hemisphere, mode, previewActive]);

  // Monsoon lightning effect
  useEffect(() => {
    const active = previewActive ? previewSeason : mode;
    if (active !== 'monsoon' || isHidden || isReducedMotion) return;
    const interval = setInterval(() => {
      if (Math.random() < 0.25) {
        setLightningActive(true);
        setTimeout(() => setLightningActive(false), 180);
      }
    }, 12000);
    return () => clearInterval(interval);
  }, [mode, previewActive, previewSeason, isHidden, isReducedMotion]);

  const resolveCurrentSeason = (): 'spring' | 'summer' | 'monsoon' | 'autumn' | 'winter' => {
    const effectiveMode = previewActive && previewSeason && previewSeason !== 'auto' ? previewSeason : mode;
    if (effectiveMode === 'spring' || effectiveMode === 'summer' || effectiveMode === 'monsoon' || effectiveMode === 'autumn' || effectiveMode === 'winter') {
      return effectiveMode;
    }
    // Auto resolution
    const month = new Date().getMonth() + 1;
    if (hemisphere === 'northern') {
      if ([3, 4, 5].includes(month)) return 'spring';
      if ([6, 7, 8].includes(month)) return 'summer';
      if ([9, 10, 11].includes(month)) return 'autumn';
      return 'winter';
    } else if (hemisphere === 'southern') {
      if ([9, 10, 11].includes(month)) return 'spring';
      if ([12, 1, 2].includes(month)) return 'summer';
      if ([3, 4, 5].includes(month)) return 'autumn';
      return 'winter';
    } else {
      if ([5, 6, 7, 8, 9, 10].includes(month)) return 'monsoon';
      return 'summer';
    }
  };

  const effectiveMode = previewActive && previewSeason ? previewSeason : mode;
  if (effectiveMode === 'off' || isHidden) {
    return (
      quickSelectorOpen && (
        <QuickSeasonModal
          onClose={() => setQuickSelectorOpen(false)}
          onSelect={(s) => {
            setQuickSelectorOpen(false);
            try {
              localStorage.setItem('ai_novel_studio_season_mode', s);
              window.dispatchEvent(new CustomEvent('season-settings-changed'));
            } catch {}
          }}
        />
      )
    );
  }

  const activeSeason = resolveCurrentSeason();
  const isMobile = typeof window !== 'undefined' && window.innerWidth < 768;
  const multiplier = isMobile ? 0.45 : intensity === 'light' ? 0.6 : intensity === 'heavy' ? 1.4 : 1.0;

  let baseCount = 18;
  if (intensity === 'normal') baseCount = 35;
  if (intensity === 'heavy') baseCount = 65;
  const count = Math.round(baseCount * multiplier);

  const particles: Particle[] = Array.from({ length: count }, (_, i) => {
    const seed = i * 1499;
    const x = seed % 100;
    const size = activeSeason === 'monsoon' ? 1.5 : 3 + (seed % 5);
    const speed = activeSeason === 'monsoon' ? 1.2 + (seed % 2) : 4 + (seed % 6);
    const opacity = 0.35 + ((seed % 6) / 10);
    const drift = -20 + (seed % 40);
    const delay = -(seed % 10);
    const rotation = seed % 360;

    let color = 'white';
    if (activeSeason === 'spring') {
      color = i % 2 === 0 ? '#ffb7c5' : '#ffffff';
    } else if (activeSeason === 'summer') {
      color = '#fde047';
    } else if (activeSeason === 'monsoon') {
      color = '#93c5fd';
    } else if (activeSeason === 'autumn') {
      const colors = ['#ea580c', '#d97706', '#ca8a04', '#b45309'];
      color = colors[i % colors.length];
    }

    return { id: i, x, y: -10, size, speed, opacity, drift, delay, rotation, color };
  });

  return (
    <>
      <div
        aria-hidden="true"
        className="fixed inset-0 z-40 pointer-events-none overflow-hidden select-none"
      >
        {/* Ambient Lighting */}
        {activeSeason === 'spring' && (
          <div className="absolute inset-0 bg-gradient-to-t from-pink-500/5 via-transparent to-pink-300/10 dark:from-pink-950/20 dark:to-pink-900/10 pointer-events-none" />
        )}
        {activeSeason === 'summer' && (
          <div className="absolute inset-0 bg-gradient-to-tr from-amber-500/10 via-yellow-300/5 to-transparent dark:from-amber-950/25 dark:to-yellow-900/10 pointer-events-none" />
        )}
        {activeSeason === 'monsoon' && (
          <div className={`absolute inset-0 bg-blue-950/15 dark:bg-blue-950/35 transition-colors duration-200 pointer-events-none ${lightningActive ? 'bg-blue-100/30 dark:bg-blue-200/25' : ''}`} />
        )}
        {activeSeason === 'autumn' && (
          <div className="absolute inset-0 bg-gradient-to-t from-amber-600/5 via-transparent to-orange-500/10 dark:from-amber-950/20 dark:to-orange-950/10 pointer-events-none" />
        )}
        {activeSeason === 'winter' && (
          <>
            <div className="absolute inset-0 bg-gradient-to-t from-[#8EDCFF]/5 via-transparent to-[#8EDCFF]/10 dark:from-[#4DA9D8]/5 dark:to-[#4DA9D8]/10 pointer-events-none" />
            <div className="absolute inset-0 shadow-[inset_0_0_60px_rgba(142,220,255,0.12)] dark:shadow-[inset_0_0_80px_rgba(77,169,216,0.15)] pointer-events-none" />
          </>
        )}

        {/* Preview Badge Indicator */}
        {previewActive && (
          <div className="absolute top-4 right-4 z-50 px-3 py-1.5 rounded-full bg-indigo-700/90 text-white text-xs font-semibold shadow-lg backdrop-blur-md animate-pulse">
            ❄️ 7-Second Preview ({activeSeason.toUpperCase()})
          </div>
        )}

        {/* Particles */}
        {!isReducedMotion && particles.map((p) => {
          let animClass = 'animate-fall';
          if (activeSeason === 'spring') animClass = 'animate-petal';
          if (activeSeason === 'autumn') animClass = 'animate-leaf';
          if (activeSeason === 'summer') animClass = 'animate-dust';
          if (activeSeason === 'monsoon') animClass = 'animate-rain';

          return (
            <div
              key={p.id}
              className={`absolute rounded-full shadow-sm ${animClass}`}
              style={{
                left: `${p.x}%`,
                width: activeSeason === 'monsoon' ? '1.5px' : `${p.size}px`,
                height: activeSeason === 'monsoon' ? `${p.size * 12}px` : `${p.size}px`,
                backgroundColor: p.color,
                opacity: p.opacity,
                animationDuration: `${p.speed}s`,
                animationDelay: `${p.delay}s`,
                animationIterationCount: 'infinite',
                animationTimingFunction: 'linear',
                transform: `rotate(${p.rotation}deg)`,
              }}
            />
          );
        })}
      </div>

      {quickSelectorOpen && (
        <QuickSeasonModal
          onClose={() => setQuickSelectorOpen(false)}
          onSelect={(s) => {
            setQuickSelectorOpen(false);
            try {
              localStorage.setItem('ai_novel_studio_season_mode', s);
              window.dispatchEvent(new CustomEvent('season-settings-changed'));
            } catch {}
          }}
        />
      )}
    </>
  );
};

interface QuickSeasonModalProps {
  onClose: () => void;
  onSelect: (s: SeasonMode) => void;
}

const QuickSeasonModal: React.FC<QuickSeasonModalProps> = ({ onClose, onSelect }) => {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Quick Season Selector"
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 pointer-events-auto"
    >
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl max-w-sm w-full p-6 shadow-2xl space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="font-display text-base font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
            <span>🌿</span> Quick Season Selector
          </h3>
          <button
            onClick={onClose}
            className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            ✕
          </button>
        </div>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          Triggered by double shake gesture. Choose your active atmosphere:
        </p>
        <div className="grid grid-cols-2 gap-2">
          {[
            { id: 'auto', label: '🤖 Automatic' },
            { id: 'spring', label: '🌸 Spring' },
            { id: 'summer', label: '☀️ Summer' },
            { id: 'monsoon', label: '🌧️ Monsoon' },
            { id: 'autumn', label: '🍂 Autumn' },
            { id: 'winter', label: '❄️ Winter' },
            { id: 'off', label: '🚫 Turn Off' },
          ].map((item) => (
            <button
              key={item.id}
              onClick={() => onSelect(item.id as SeasonMode)}
              className="min-h-[44px] px-3 py-2.5 rounded-xl border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-xs font-semibold text-zinc-800 dark:text-zinc-200 text-left flex items-center gap-2"
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
