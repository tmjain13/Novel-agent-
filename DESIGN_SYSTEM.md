# AI Novel Studio — Design System & UI Specifications

**Version:** 1.0.0  
**Scope:** Design tokens, component guidelines, typography, and styling standards for AI Novel Studio.

---

## 1. Design Tokens & Color Palette

### Colors
- **Primary / Brand:** `#681D2B` (Deep Maroon)
- **Primary Hover:** `#521621`
- **Accent / Gold:** `#9B783E` (Muted Gold)
- **Background / Canvas:** `#F5EFEB` (Warm Ivory)
- **Surface / Card:** `#FFFFFF`
- **Text Primary:** `#292321` (Warm Ink)
- **Text Muted:** `#716662`
- **Border / Divider:** `#E8DFD4`
- **Success:** `#2D6A4F`
- **Warning:** `#D97706`
- **Error:** `#991B1B`

### Shadows & Elevation
- **Card Shadow:** `0 1px 3px rgba(41, 35, 33, 0.08), 0 1px 2px rgba(41, 35, 33, 0.04)`
- **Modal Shadow:** `0 20px 25px -5px rgba(41, 35, 33, 0.15), 0 10px 10px -5px rgba(41, 35, 33, 0.04)`

---

## 2. Typography & Scale

- **Font Family:** Inter, Mukta, Noto Sans, system-ui, sans-serif.
- **Scale:**
  - `text-xs`: 12px / line-height 16px
  - `text-sm`: 14px / line-height 20px
  - `text-base`: 16px / line-height 24px (Minimum body text)
  - `text-lg`: 18px / line-height 28px
  - `text-xl`: 20px / line-height 28px
  - `text-2xl`: 24px / line-height 32px

---

## 3. Touch Targets & Responsive Rules

- **Minimum Touch Target:** 48px × 48px for all mobile interactive controls.
- **Viewport Support:** Minimum supported width 360px without horizontal overflow.
- **Layout Breakpoints:**
  - Mobile: `< 768px` (Single column with drawer)
  - Tablet: `768px – 1023px` (Adaptive 2-panel)
  - Desktop: `>= 1024px` (Full 3-panel workspace)

---

## 4. Accessibility Standards

- **Contrast Ratios:** All text meets WCAG AA standards (minimum 4.5:1 for body text against backgrounds).
- **Focus Indicators:** Visible ring (`focus:outline-none focus:ring-2 focus:ring-[#681D2B] focus:ring-offset-2`).
- **ARIA Attributes:** Dialogs use `role="dialog"`, `aria-modal="true"`, tabs use `role="tablist"` and `role="tab"`.
