import React, { useState, useEffect } from 'react';

export type WinterLevel = 'off' | 'light' | 'normal' | 'heavy';

interface Snowflake {
  id: number;
  x: number; // percentage width
  y: number; // initial top percentage
  size: number; // px
  speed: number; // duration seconds
  opacity: number;
  drift: number; // horizontal sway distance
  delay: number;
}

export const WinterWonderlandOverlay: React.FC = () => {
  const [level, setLevel] = useState<WinterLevel>(() => {
    try {
      return (localStorage.getItem('ai_novel_studio_winter_level') as WinterLevel) || 'off';
    } catch {
      return 'off';
    }
  });

  const [isHidden, setIsHidden] = useState(false);
  const [isReducedMotion, setIsReducedMotion] = useState(false);

  useEffect(() => {
    const handleStorage = () => {
      try {
        const saved = (localStorage.getItem('ai_novel_studio_winter_level') as WinterLevel) || 'off';
        setLevel(saved);
      } catch {
        // ignore
      }
    };
    window.addEventListener('storage', handleStorage);

    // Custom event for instant update within app tabs
    const handleCustomEvent = (e: Event) => {
      const custom = e as CustomEvent<WinterLevel>;
      if (custom.detail) {
        setLevel(custom.detail);
      }
    };
    window.addEventListener('winter-level-changed', handleCustomEvent as EventListener);

    // Visibility change handler to pause animations when tab is hidden
    const handleVisibility = () => {
      setIsHidden(document.hidden);
    };
    document.addEventListener('visibilitychange', handleVisibility);

    // Reduced motion media query
    const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    setIsReducedMotion(mediaQuery.matches);
    const handleMotionChange = (m: MediaQueryListEvent) => setIsReducedMotion(m.matches);
    mediaQuery.addEventListener('change', handleMotionChange);

    return () => {
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('winter-level-changed', handleCustomEvent as EventListener);
      document.removeEventListener('visibilitychange', handleVisibility);
      mediaQuery.removeEventListener('change', handleMotionChange);
    };
  }, []);

  if (level === 'off' || isHidden) {
    return null;
  }

  // Determine flake count based on level & mobile viewport
  const isMobile = typeof window !== 'undefined' && window.innerWidth < 768;
  const countMultiplier = isMobile ? 0.4 : 1.0;
  
  let baseCount = 15;
  if (level === 'normal') baseCount = 35;
  if (level === 'heavy') baseCount = 75;
  const finalCount = Math.round(baseCount * countMultiplier);

  // Generate stable snowflakes
  const snowflakes: Snowflake[] = Array.from({ length: finalCount }, (_, i) => {
    const seed = i * 1337;
    const x = (seed % 100);
    const size = 2 + (seed % 4) + (i % 3 === 0 ? 3 : 0); // mix of tiny and larger flakes
    const speed = 4 + (seed % 6) + (i % 2 === 0 ? 2 : 0);
    const opacity = 0.3 + ((seed % 7) / 10);
    const drift = -15 + (seed % 30);
    const delay = -(seed % 10);
    return { id: i, x, y: -10, size, speed, opacity, drift, delay };
  });

  return (
    <div
      aria-hidden="true"
      className="fixed inset-0 z-40 pointer-events-none overflow-hidden select-none"
    >
      {/* Subtle frost edges & icy blue atmospheric glow */}
      <div className="absolute inset-0 bg-gradient-to-t from-[#8EDCFF]/5 via-transparent to-[#8EDCFF]/10 dark:from-[#4DA9D8]/5 dark:to-[#4DA9D8]/10 pointer-events-none" />
      <div className="absolute inset-0 shadow-[inset_0_0_60px_rgba(142,220,255,0.12)] dark:shadow-[inset_0_0_80px_rgba(77,169,216,0.15)] pointer-events-none" />

      {/* Snowflakes */}
      {!isReducedMotion && snowflakes.map((flake) => (
        <div
          key={flake.id}
          className="absolute rounded-full bg-white dark:bg-[#EAF8FF] shadow-[0_0_6px_rgba(255,255,255,0.9)] animate-fall"
          style={{
            left: `${flake.x}%`,
            width: `${flake.size}px`,
            height: `${flake.size}px`,
            opacity: flake.opacity,
            animationDuration: `${flake.speed}s`,
            animationDelay: `${flake.delay}s`,
            animationIterationCount: 'infinite',
            animationTimingFunction: 'linear',
            transform: `translateX(${flake.drift}px)`,
          }}
        />
      ))}
    </div>
  );
};
