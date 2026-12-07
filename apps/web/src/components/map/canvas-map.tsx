'use client';

import Link from 'next/link';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  AppWindow,
  Bot,
  Building2,
  ChevronDown,
  ChevronUp,
  CirclePlay,
  Copy,
  Folder,
  Hash,
  Layers,
  Maximize,
  Minus,
  Plus,
  Stamp,
  SquareCheck,
  Target,
  User,
  CircleSlash,
  type LucideIcon,
} from 'lucide-react';
import { hotEdges, resolveKey, selectionRect, type MapLayout, type MapNode } from './layout';
import { StatusWord } from './status-word';

/** One row of the Layers tree; `key` null is a heading that is not selectable. */
export interface LayerItem {
  key: string | null;
  text: string;
  children?: LayerItem[];
}

interface Cam {
  cx: number;
  cy: number;
  s: number;
}
const MIN = 0.3;
const MAX = 2.5;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

const ICON: Record<MapNode['kind'], LucideIcon> = {
  company: Building2,
  objective: Target,
  project: Folder,
  application: AppWindow,
  person: User,
  agent: Bot,
  task: SquareCheck,
  run: CirclePlay,
  count: Stamp,
  note: CircleSlash,
  link: Plus,
};

interface View {
  w: number;
  h: number;
  /** The anchor: where the camera centre lands. */
  ax: number;
  ay: number;
  /** The free band of the viewport, clear of the floating controls and the sheet. */
  top: number;
  bot: number;
}
const VIEW0: View = { w: 800, h: 640, ax: 400, ay: 320, top: 0, bot: 640 };

type Rect = { x: number; y: number; w: number; h: number };

/**
 * The camera that shows a rectangle in the free band: its centre (its top when taller than the
 * band), then pulled in so the map's edge never leaves a wide empty band.
 */
function camForRect(layout: MapLayout, r: Rect, s: number, v: View): Cam {
  const mid = (v.top + v.bot) / 2;
  const tall = r.h * s > v.bot - v.top - 16;
  let cx = r.x + r.w / 2;
  let cy = tall ? r.y - (v.top + 16 - v.ay) / s : r.y + r.h / 2 - (mid - v.ay) / s;
  const loX = (v.ax - 24) / s;
  const hiX = layout.width - (v.w - 24 - v.ax) / s;
  cx = loX > hiX ? layout.width / 2 : Math.min(hiX, Math.max(loX, cx));
  const loY = (v.ay - Math.max(72, v.top + 8)) / s;
  const hiY = layout.height - (v.bot - 24 - v.ay) / s;
  cy = loY > hiY ? layout.height / 2 - (mid - v.ay) / s : Math.min(hiY, Math.max(loY, cy));
  return { cx, cy, s };
}
function camFor(layout: MapLayout, key: string, s: number, v: View): Cam {
  const r = selectionRect(layout, resolveKey(layout, key)) ?? selectionRect(layout, 'company');
  return r ? camForRect(layout, r, s, v) : { cx: layout.width / 2, cy: layout.height / 2, s };
}
/** The whole map in the free band. */
function fitCam(layout: MapLayout, v: View): Cam {
  const s = clamp(
    Math.min((v.w - 48) / layout.width, (v.bot - v.top - 48) / layout.height),
    MIN,
    MAX,
  );
  return { s, cx: layout.width / 2, cy: layout.height / 2 - ((v.top + v.bot) / 2 - v.ay) / s };
}

/** Phone sheet: half open, full height, or collapsed to its handle (map only). */
type Sheet = 'half' | 'full' | 'map';

/**
 * The company as a map (ADR-0215): pan, zoom, minimap and Layers around server-rendered nodes.
 * Selecting a node is a soft navigation to `?node=`; this component stays mounted, so the
 * camera glides to the new selection while the inspector (children) re-renders on the server.
 */
export function CanvasMap({
  layout,
  selected,
  offMap,
  prefix,
  layers,
  companies,
  children,
}: {
  layout: MapLayout;
  selected: string;
  /** How to name a selection the map does not draw (a task or run read by id). */
  offMap: string | null;
  /** `/t/…/map?…&node=` */
  prefix: string;
  layers: LayerItem[];
  companies: { id: string; name: string; href: string; current: boolean }[];
  children: ReactNode;
}) {
  const [sel, setSel] = useState(selected);
  const key = resolveKey(layout, sel);
  const [cam, setCam] = useState<Cam>(() => camFor(layout, selected, 0.94, VIEW0));
  const [glide, setGlide] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);
  const [sheet, setSheet] = useState<Sheet>('half');
  const [narrow, setNarrow] = useState(false);
  const [view, setView] = useState<View>(VIEW0);
  const [ready, setReady] = useState(false);
  /** What the camera follows when the view changes size: the selection, the whole map, or
   * nothing (the person moved it). */
  const mode = useRef<'sel' | 'fit' | 'free'>('sel');
  const stage = useRef<HTMLDivElement>(null);
  const aside = useRef<HTMLElement>(null);
  const handle = useRef<HTMLButtonElement>(null);
  const insBody = useRef<HTMLDivElement>(null);
  const vp = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const layersBtn = useRef<HTMLButtonElement>(null);
  const camRef = useRef(cam);
  const viewRef = useRef(view);
  useLayoutEffect(() => {
    camRef.current = cam;
    viewRef.current = view;
  });

  // Back, Forward and direct links change `selected`; follow them.
  const [prevSelected, setPrevSelected] = useState(selected);
  if (selected !== prevSelected) {
    setPrevSelected(selected);
    setSel(selected);
  }
  // A new selection's details start at their top.
  useEffect(() => {
    if (aside.current) aside.current.scrollTop = 0;
  }, [selected]);

  const move = useCallback((next: Cam, smooth: boolean) => {
    setGlide(smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches);
    setCam({
      s: clamp(next.s, MIN, MAX),
      cx: next.cx,
      cy: next.cy,
    });
  }, []);

  // The viewport's size and the world's anchor (the point the camera centre lands on).
  useLayoutEffect(() => {
    const el = vp.current;
    const w = world.current;
    if (!el || !w) return;
    const measure = () => {
      const isNarrow = matchMedia('(max-width: 1023px)').matches;
      setNarrow(isNarrow);
      if (!isNarrow) setSheet('half');
      const vr = el.getBoundingClientRect();
      const box = (sel: string) => {
        const r = stage.current?.querySelector(sel)?.getBoundingClientRect();
        return r && r.height > 0 ? r : null;
      };
      // The map's free band: below the Layers button, above the zoom bar and minimap, and (on a
      // phone) above the sheet, whose top is twice the anchor.
      const ay = w.offsetTop;
      const free = Math.min(el.clientHeight, ay * 2);
      // A control in the band's upper half pushes its top down; one in the lower half lifts its
      // bottom.
      let top = 0;
      let bot = free;
      for (const r of ['.cmap-toolbar', '.cmap-zoom', '.cmap-minimap'].map(box)) {
        if (!r) continue;
        const [t, b] = [r.top - vr.top, r.bottom - vr.top];
        if ((t + b) / 2 < free / 2) top = Math.max(top, b + 8);
        else bot = Math.min(bot, t - 12);
      }
      if (bot - top < 64) [top, bot] = [0, free];
      setView({ w: el.clientWidth, h: el.clientHeight, ax: w.offsetLeft, ay, top, bot });
      setReady(true);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [layersOpen, sheet]);

  // Glide to the selection whenever it changes; the first time, settle once the size is known.
  const lastKey = useRef<string | null>(null);
  const shape = `${layout.width}x${layout.height}`;
  useEffect(() => {
    if (!ready) return;
    const first = lastKey.current === null;
    // A new selection glides; a new size (Layers opened, sheet moved, window resized) keeps the
    // camera's mode: the selection stays centred, a fitted map stays fitted.
    const smooth = !first;
    const fresh = lastKey.current !== key;
    lastKey.current = key;
    if (fresh) mode.current = 'sel';
    else if (mode.current === 'fit') return move(fitCam(layout, viewRef.current), smooth);
    else if (mode.current === 'free') return;
    // A phone starts a little further out, so a node's neighbours show around it.
    const s = first
      ? viewRef.current.w < 640
        ? 0.8
        : camRef.current.s
      : fresh
        ? Math.max(0.7, camRef.current.s)
        : camRef.current.s;
    move(camFor(layout, key, s, viewRef.current), smooth);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `shape` stands for the layout
  }, [key, shape, ready, move, view.w, view.h, view.top, view.bot]);

  /** World point under a viewport point. */
  const zoomAt = useCallback(
    (f: number, px: number, py: number, smooth: boolean) => {
      const c = camRef.current;
      const v = viewRef.current;
      const wx = c.cx + (px - v.ax) / c.s;
      const wy = c.cy + (py - v.ay) / c.s;
      const s = clamp(c.s * f, MIN, MAX);
      mode.current = 'free';
      move({ s, cx: wx - (px - v.ax) / s, cy: wy - (py - v.ay) / s }, smooth);
    },
    [move],
  );
  const zoomCentre = useCallback(
    (f: number) => zoomAt(f, viewRef.current.ax, viewRef.current.ay, true),
    [zoomAt],
  );
  const pan = useCallback(
    (dx: number, dy: number, smooth: boolean) => {
      const c = camRef.current;
      mode.current = 'free';
      move({ ...c, cx: c.cx + dx / c.s, cy: c.cy + dy / c.s }, smooth);
    },
    [move],
  );
  const fit = useCallback(() => {
    mode.current = 'fit';
    move(fitCam(layout, viewRef.current), true);
  }, [layout, move]);

  // Wheel and trackpad: zoom around the cursor (pinch arrives as ctrl+wheel); shift pans sideways.
  useEffect(() => {
    const el = vp.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.shiftKey && !e.ctrlKey) return pan(e.deltaY || e.deltaX, 0, false);
      const r = el.getBoundingClientRect();
      const k = e.ctrlKey ? 0.01 : 0.0015;
      const d = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-d * k), e.clientX - r.left, e.clientY - r.top, false);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [pan, zoomAt]);

  // Drag anywhere pans, nodes included, once the pointer has moved a few pixels (a tap on a
  // node still selects it); two fingers pinch wherever they land. A drag that started on a node
  // swallows the click that follows it.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<number | null>(null);
  const panning = useRef(false);
  const dragged = useRef(false);
  const [dragging, setDragging] = useState(false);
  const capture = (id: number) => {
    try {
      vp.current?.setPointerCapture(id);
    } catch {
      // The pointer has already gone; nothing to capture.
    }
  };
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if (pointers.current.size === 0) dragged.current = false;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      panning.current = true;
      dragged.current = true;
      for (const id of pointers.current.keys()) capture(id);
      setDragging(true);
    }
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const p = pointers.current.get(e.pointerId);
    if (!p) return;
    // A press released outside the map (never captured) left its entry behind.
    if (e.buttons === 0) return onPointerUp(e);
    const pts = [...pointers.current.values()];
    if (!panning.current) {
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < 6) return;
      panning.current = true;
      dragged.current = true;
      capture(e.pointerId);
      setDragging(true);
    }
    if (pts.length === 2) {
      const [a, b] = pts as [{ x: number; y: number }, { x: number; y: number }];
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const [a2, b2] = [...pointers.current.values()] as [
        { x: number; y: number },
        { x: number; y: number },
      ];
      const dist = Math.hypot(a2.x - b2.x, a2.y - b2.y);
      const before = pinch.current ?? Math.hypot(a.x - b.x, a.y - b.y);
      pinch.current = dist;
      const r = vp.current?.getBoundingClientRect();
      if (!r) return;
      zoomAt(dist / before, (a2.x + b2.x) / 2 - r.left, (a2.y + b2.y) / 2 - r.top, false);
      return;
    }
    pan(p.x - e.clientX, p.y - e.clientY, false);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const onPointerUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    pinch.current = null;
    if (pointers.current.size === 0) {
      panning.current = false;
      setDragging(false);
    }
  };
  const onClickCapture = (e: React.MouseEvent) => {
    if (!dragged.current) return;
    dragged.current = false;
    e.preventDefault();
    e.stopPropagation();
  };

  // Keys: Escape closes Layers, then collapses a full-height sheet. The single-key shortcuts
  // (arrows, + − 0, L) work only with focus on the map's stage (WCAG 2.1.4): never with focus
  // on the page body or in the details. The viewport itself takes focus for them.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement;
      if (t.closest?.('input,textarea,select,[contenteditable],[role="dialog"]')) return;
      if (e.key === 'Escape') {
        if (layersOpen) {
          setLayersOpen(false);
          layersBtn.current?.focus();
        } else if (sheet === 'full') {
          setSheet('half');
          handle.current?.focus();
        } else return;
        e.preventDefault();
        return;
      }
      if (!stage.current?.contains(t)) return;
      const inMap = Boolean(vp.current?.contains(t));
      const step = e.shiftKey ? 240 : 80;
      switch (e.key) {
        case 'l':
        case 'L':
          setLayersOpen((o) => !o);
          break;
        case '+':
        case '=':
          zoomCentre(1.25);
          break;
        case '-':
        case '_':
          zoomCentre(1 / 1.25);
          break;
        case '0':
          fit();
          break;
        case 'ArrowLeft':
          if (!inMap) return;
          pan(-step, 0, true);
          break;
        case 'ArrowRight':
          if (!inMap) return;
          pan(step, 0, true);
          break;
        case 'ArrowUp':
          if (!inMap) return;
          pan(0, -step, true);
          break;
        case 'ArrowDown':
          if (!inMap) return;
          pan(0, step, true);
          break;
        default:
          return;
      }
      e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [fit, layersOpen, sheet, pan, zoomCentre]);

  // Tab through nodes: a node focused off-screen is brought into view.
  const onFocus = (e: React.FocusEvent) => {
    const el = (e.target as Element).closest<HTMLElement>('[data-rect]');
    if (!el || !vp.current) return;
    vp.current.scrollLeft = 0;
    vp.current.scrollTop = 0;
    const [x, y, w, h] = (el.dataset.rect ?? '').split(',').map(Number) as [
      number,
      number,
      number,
      number,
    ];
    const c = camRef.current;
    const v = viewRef.current;
    const pad = 16;
    const x0 = v.ax + (x - c.cx) * c.s;
    const y0 = v.ay + (y - c.cy) * c.s;
    // In view means inside the free band, not under the Layers button, zoom bar or minimap.
    if (x0 < pad || x0 + w * c.s > v.w - pad || y0 < v.top || y0 + h * c.s > v.bot) {
      mode.current = 'free';
      // A node taller than the band (a short screen) is shown whole, a little further out.
      // A frame shows from its top instead.
      const s = el.classList.contains('cmap-node')
        ? Math.max(MIN, Math.min(c.s, (v.bot - v.top - 16) / h, (v.w - 2 * pad) / w))
        : c.s;
      move(camForRect(layout, { x, y, w, h }, s, v), true);
    }
  };

  // Phone: a tap outside the Layers menu closes it.
  useEffect(() => {
    if (!layersOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!matchMedia('(max-width: 1023px)').matches) return;
      const t = e.target as Element;
      if (!t.closest('#cmap-layers') && !t.closest('#cmap-layers-btn')) setLayersOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [layersOpen]);

  const hot = hotEdges(layout, key);
  const selRect = selectionRect(layout, key);
  const selNode = layout.nodes.find((n) => n.key === key);
  const selFrame = layout.frames.find((f) => f.key === key);
  const selName = selNode?.title ?? selFrame?.label ?? offMap ?? 'nothing';
  const go = (k: string) => () => setSel(k);
  // A changed selection is announced once; the first one is the page's own heading.
  const [said, setSaid] = useState('');
  const [saidKey, setSaidKey] = useState(key);
  if (key !== saidKey) {
    setSaidKey(key);
    setSaid(`Showing details: ${selName}`);
  }
  const mmView = {
    x: cam.cx - view.ax / cam.s,
    y: cam.cy - view.ay / cam.s,
    w: view.w / cam.s,
    h: view.h / cam.s,
  };
  const minimapClick = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    mode.current = 'free';
    move(
      {
        s: cam.s,
        cx: ((e.clientX - r.left) / r.width) * layout.width,
        cy: ((e.clientY - r.top) / r.height) * layout.height,
      },
      true,
    );
  };

  // Frames are drawn before their first node, so Tab reads the frame label, then its contents.
  const started = new Set<string>();
  const frameEl = (id: string) => {
    const f = layout.frames.find((x) => x.id === id);
    if (!f) return null;
    const isSel = f.key !== null && f.key === key;
    const labelInner = (
      <>
        <Hash aria-hidden="true" />
        {f.label}
        <span>{f.sub}</span>
      </>
    );
    return (
      <Fragment key={`frame-${f.id}`}>
        <div
          className="cmap-frame"
          data-sel={isSel || undefined}
          style={{ left: f.x, top: f.y, width: f.w, height: f.h }}
        />
        {f.key ? (
          <Link
            href={`${prefix}${f.key}`}
            scroll={false}
            className="cmap-frame-label"
            data-rect={`${f.x},${f.y - 30},${f.w},${f.h + 30}`}
            data-sel={isSel || undefined}
            aria-current={isSel ? 'true' : undefined}
            aria-label={`${f.label} frame, ${f.sub}`}
            onClick={go(f.key)}
            style={{ left: f.x, top: f.y - 30 }}
          >
            {labelInner}
          </Link>
        ) : (
          <span className="cmap-frame-label" style={{ left: f.x, top: f.y - 30 }}>
            {labelInner}
          </span>
        )}
      </Fragment>
    );
  };

  const layerList = (items: LayerItem[]): ReactNode => (
    <ul>
      {items.map((it, i) => (
        <li key={`${it.key ?? it.text}-${i}`}>
          {it.key ? (
            <Link
              href={`${prefix}${it.key}`}
              scroll={false}
              aria-current={resolveKey(layout, it.key) === key ? 'true' : undefined}
              onClick={() => {
                if (it.key) setSel(it.key);
                if (matchMedia('(max-width: 1023px)').matches) setLayersOpen(false);
              }}
            >
              <span className="cmap-lt">{it.text}</span>
            </Link>
          ) : (
            <span className="cmap-static">{it.text}</span>
          )}
          {it.children && it.children.length > 0 && layerList(it.children)}
        </li>
      ))}
    </ul>
  );

  return (
    <div className="cmap" data-layers={layersOpen ? 'open' : 'closed'} data-sheet={sheet}>
      <div ref={stage} className="cmap-stage" inert={narrow && sheet === 'full'}>
        <a
          href="#cmap-ins-body"
          className="skip-link"
          onClick={(e) => {
            e.preventDefault();
            // Short viewports (200% zoom) leave only a sliver at half height.
            if (narrow && sheet !== 'full') setSheet(innerHeight < 600 ? 'full' : 'half');
            requestAnimationFrame(() => {
              insBody.current?.focus();
              insBody.current?.scrollIntoView({ block: 'start' });
            });
          }}
        >
          Skip to details
        </a>
        <nav id="cmap-layers" className="cmap-layers" aria-label="Layers" hidden={!layersOpen}>
          <h2>Layers</h2>
          {companies.length > 0 && (
            <>
              <p className="cmap-layers-label">Company</p>
              <ul>
                {companies.map((c) => (
                  <li key={c.id}>
                    <Link href={c.href} aria-current={c.current ? 'page' : undefined}>
                      <span className="cmap-lt">{c.name}</span>
                    </Link>
                  </li>
                ))}
              </ul>
              <p className="cmap-layers-label">This map</p>
            </>
          )}
          {layerList(layers)}
          <p className="cmap-hint">
            Press <kbd>L</kbd> to show or hide.
          </p>
        </nav>
        <div className="cmap-toolbar">
          <button
            ref={layersBtn}
            id="cmap-layers-btn"
            type="button"
            className="cmap-tool"
            aria-expanded={layersOpen}
            aria-controls="cmap-layers"
            aria-keyshortcuts="L"
            onClick={() => setLayersOpen((o) => !o)}
          >
            <Layers aria-hidden="true" />
            Layers
            <kbd aria-hidden="true">L</kbd>
          </button>
        </div>
        <div
          ref={vp}
          className="cmap-viewport select-none focus-visible:-outline-offset-4"
          tabIndex={0}
          data-dragging={dragging || undefined}
          onClickCapture={onClickCapture}
          onDragStart={(e) => e.preventDefault()}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onFocus={onFocus}
          role="region"
          aria-label={`Map of the company. Selected: ${selName}. Drag or use arrow keys to move, plus and minus to zoom.`}
        >
          <div
            ref={world}
            className="cmap-world"
            data-glide={glide || undefined}
            onTransitionEnd={() => setGlide(false)}
            style={
              {
                width: layout.width,
                height: layout.height,
                '--cx': cam.cx,
                '--cy': cam.cy,
                '--s': cam.s,
              } as React.CSSProperties
            }
          >
            <svg
              className="cmap-edges"
              width={layout.width}
              height={layout.height}
              aria-hidden="true"
            >
              <defs>
                <marker
                  id="cmap-arrow"
                  viewBox="0 0 10 10"
                  refX="7"
                  refY="5"
                  markerWidth="11"
                  markerHeight="11"
                  markerUnits="userSpaceOnUse"
                  orient="auto-start-reverse"
                >
                  <path d="M0 0L10 5L0 10z" className="cmap-ah" />
                </marker>
                <marker
                  id="cmap-arrow-hot"
                  viewBox="0 0 10 10"
                  refX="7"
                  refY="5"
                  markerWidth="11"
                  markerHeight="11"
                  markerUnits="userSpaceOnUse"
                  orient="auto-start-reverse"
                >
                  <path d="M0 0L10 5L0 10z" className="cmap-ah" data-hot />
                </marker>
              </defs>
              {layout.edges.map((e) => (
                <path
                  key={e.id}
                  d={e.d}
                  data-kind={e.kind}
                  data-hot={hot.has(e.id) || undefined}
                  markerEnd={
                    e.kind === 'waits'
                      ? `url(#${hot.has(e.id) ? 'cmap-arrow-hot' : 'cmap-arrow'})`
                      : undefined
                  }
                />
              ))}
              {layout.edges.map(
                (e) =>
                  e.label &&
                  e.labelAt && (
                    <text
                      key={`t-${e.id}`}
                      x={e.labelAt.x}
                      y={e.labelAt.y}
                      textAnchor={e.labelAt.anchor}
                      data-hot={hot.has(e.id) || undefined}
                    >
                      {e.label}
                    </text>
                  ),
              )}
            </svg>
            {layout.lanes.map((l) => (
              <span key={`${l.x}-${l.y}`} className="cmap-lane" style={{ left: l.x, top: l.y }}>
                {l.text}
              </span>
            ))}
            {layout.nodes.map((n) => {
              const out: ReactNode[] = [];
              if (n.frame && !started.has(n.frame)) {
                started.add(n.frame);
                out.push(frameEl(n.frame));
              }
              const Icon = n.copies > 1 ? Copy : ICON[n.kind];
              const isSel = n.key === key;
              const style = { left: n.x, top: n.y, width: n.w, height: n.h };
              const body = (
                <>
                  {n.label && (
                    <span className="cmap-kind">
                      <Icon aria-hidden="true" />
                      {n.label}
                    </span>
                  )}
                  <span className="cmap-t">{n.title}</span>
                  {n.status && <StatusWord status={n.status} />}
                  {n.meta && <span className="cmap-meta">{n.meta}</span>}
                  {n.sub && <span className="cmap-s">{n.sub}</span>}
                </>
              );
              const common = {
                className: 'cmap-node',
                'data-kind': n.kind,
                'data-tone': n.status?.tone,
                'data-copies': n.copies > 1 || undefined,
                'data-rect': `${n.x},${n.y},${n.w},${n.h}`,
                style,
              };
              if (n.selectable)
                out.push(
                  <Link
                    key={n.key}
                    href={`${prefix}${n.key}`}
                    scroll={false}
                    {...common}
                    data-sel={isSel || undefined}
                    aria-current={isSel ? 'true' : undefined}
                    aria-label={n.name}
                    onClick={go(n.key)}
                  >
                    {body}
                  </Link>,
                );
              else if (n.href)
                out.push(
                  <Link key={n.key} href={n.href} {...common} aria-label={n.name}>
                    <Plus aria-hidden="true" />
                    <span className="cmap-t">{n.title}</span>
                  </Link>,
                );
              else
                out.push(
                  <div key={n.key} {...common}>
                    {body}
                  </div>,
                );
              return out;
            })}
            {selRect && (
              <div
                className="cmap-ring"
                aria-hidden="true"
                style={{
                  left: selRect.x - 6,
                  top: selRect.y - 6,
                  width: selRect.w + 12,
                  height: selRect.h + 12,
                }}
              />
            )}
          </div>
        </div>
        <div className="cmap-minimap" aria-hidden="true">
          <svg viewBox={`0 0 ${layout.width} ${layout.height}`} onPointerDown={minimapClick}>
            {layout.frames.map((f) => (
              <rect
                key={f.id}
                x={f.x}
                y={f.y}
                width={f.w}
                height={f.h}
                className="cmap-mm-frame"
                data-sel={f.key === key || undefined}
              />
            ))}
            {layout.nodes.map((n) => (
              <rect
                key={n.key}
                x={n.x}
                y={n.y}
                width={n.w}
                height={n.h}
                rx={8}
                className="cmap-mm-node"
                data-tone={n.status?.tone}
                data-sel={n.key === key || undefined}
              />
            ))}
            <rect
              x={mmView.x}
              y={mmView.y}
              width={mmView.w}
              height={mmView.h}
              className="cmap-mm-view"
            />
          </svg>
          <p>Viewing {selName}</p>
        </div>
        <p className="sr-only" role="status">
          {said}
        </p>
        <div className="cmap-zoom" role="group" aria-label="Zoom">
          <button type="button" onClick={() => zoomCentre(1 / 1.25)} aria-label="Zoom out">
            <Minus aria-hidden="true" />
          </button>
          <output aria-label="Zoom level" aria-live="off">
            {Math.round(cam.s * 100)}%
          </output>
          <button type="button" onClick={() => zoomCentre(1.25)} aria-label="Zoom in">
            <Plus aria-hidden="true" />
          </button>
          <button type="button" className="cmap-fit" onClick={fit}>
            <Maximize aria-hidden="true" />
            Fit
          </button>
        </div>
      </div>
      <aside ref={aside} className="cmap-inspector" aria-labelledby="cmap-title">
        <div className="cmap-handle">
          <button
            ref={handle}
            type="button"
            aria-expanded={sheet !== 'map'}
            aria-controls="cmap-ins-body"
            onClick={() => setSheet((x) => (x === 'half' ? 'full' : 'half'))}
          >
            {sheet === 'full' ? (
              <ChevronDown aria-hidden="true" />
            ) : (
              <ChevronUp aria-hidden="true" />
            )}
            {sheet === 'full'
              ? 'Show the map again'
              : sheet === 'map'
                ? `Show details: ${selName}`
                : 'Details full height'}
          </button>
          {sheet === 'half' && (
            <button
              type="button"
              aria-controls="cmap-ins-body"
              onClick={() => {
                setSheet('map');
                // This button goes away with the details; keep focus on the sheet's handle.
                requestAnimationFrame(() => handle.current?.focus());
              }}
            >
              <ChevronDown aria-hidden="true" />
              Map only
            </button>
          )}
        </div>
        {/* Collapsed to its handle, the details are off screen: keep Tab out of them. */}
        <div
          ref={insBody}
          id="cmap-ins-body"
          className="cmap-ins-body"
          tabIndex={-1}
          inert={narrow && sheet === 'map'}
        >
          {children}
        </div>
      </aside>
    </div>
  );
}
