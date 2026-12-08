'use client';

import { createElement, type ReactNode } from 'react';
import { MATH_ATTRIBUTES, MATH_TAGS, type MathNode, type ViewerModel } from '@aicos/contracts';

/**
 * Cowork 22e: draw an inert viewer model. Every element is fixed here (MathML from the contract's
 * whitelist, or plain SVG shapes); every string from the model is a React text child, escaped.
 * Nothing from the artifact becomes markup, a URL, a style or an event handler.
 */
const TAGS = new Set<string>(MATH_TAGS);
const ATTRS = new Set<string>(MATH_ATTRIBUTES);

function MathEl({ node }: { node: MathNode }): ReactNode {
  if (!TAGS.has(node.t)) return null;
  const props: Record<string, string> = {};
  for (const [k, v] of Object.entries(node.a ?? {}))
    if (ATTRS.has(k) && typeof v === 'string') props[k] = v;
  const kids = node.k?.map((k, i) => <MathEl key={i} node={k} />) ?? node.c ?? null;
  return createElement(node.t, props, kids);
}

const LINE = 'stroke-current';

function Lines({
  text,
  x,
  y,
  anchor = 'middle',
}: {
  text: string;
  x: number;
  y: number;
  anchor?: 'middle' | 'start';
}) {
  const lines = text.split('\n');
  const top = y - ((lines.length - 1) * 16) / 2;
  return (
    <text
      x={x}
      y={top}
      textAnchor={anchor}
      dominantBaseline="middle"
      className="fill-current text-[13px]"
    >
      {lines.map((l, i) => (
        <tspan key={i} x={x} dy={i === 0 ? 0 : 16}>
          {l}
        </tspan>
      ))}
    </text>
  );
}

const Arrow = ({ id }: { id: string }) => (
  <defs>
    <marker
      id={id}
      viewBox="0 0 10 10"
      refX="9"
      refY="5"
      markerWidth="7"
      markerHeight="7"
      orient="auto-start-reverse"
    >
      <path d="M0,0 L10,5 L0,10 z" className="fill-current" />
    </marker>
  </defs>
);

type Flow = Extract<ViewerModel, { kind: 'flowchart' }>;
type Seq = Extract<ViewerModel, { kind: 'sequence' }>;
type Timing = Extract<ViewerModel, { kind: 'timing' }>;

function shapeOf(n: Flow['nodes'][number]) {
  const common = { className: `${LINE} fill-background`, strokeWidth: 1.5 };
  switch (n.shape) {
    case 'diamond': {
      const cx = n.x + n.w / 2;
      const cy = n.y + n.h / 2;
      return (
        <polygon
          points={`${cx},${n.y} ${n.x + n.w},${cy} ${cx},${n.y + n.h} ${n.x},${cy}`}
          {...common}
        />
      );
    }
    case 'circle':
      return (
        <ellipse cx={n.x + n.w / 2} cy={n.y + n.h / 2} rx={n.w / 2} ry={n.h / 2} {...common} />
      );
    case 'round':
      return <rect x={n.x} y={n.y} width={n.w} height={n.h} rx={10} {...common} />;
    case 'stadium':
      return <rect x={n.x} y={n.y} width={n.w} height={n.h} rx={n.h / 2} {...common} />;
    default:
      return <rect x={n.x} y={n.y} width={n.w} height={n.h} {...common} />;
  }
}

function FlowchartSvg({ m, uid }: { m: Flow; uid: string }) {
  return (
    <>
      <Arrow id={`${uid}-a`} />
      {m.edges.map((e, i) => (
        <g key={i}>
          <polyline
            points={e.points.map(([x, y]) => `${x},${y}`).join(' ')}
            fill="none"
            className={LINE}
            strokeWidth={e.style === 'thick' ? 3 : 1.5}
            strokeDasharray={e.style === 'dotted' ? '4 4' : undefined}
            markerEnd={e.arrow ? `url(#${uid}-a)` : undefined}
          />
          {e.label && e.labelAt && <Lines text={e.label} x={e.labelAt[0]} y={e.labelAt[1] - 8} />}
        </g>
      ))}
      {m.nodes.map((n) => (
        <g key={n.id}>
          {shapeOf(n)}
          <Lines text={n.label} x={n.x + n.w / 2} y={n.y + n.h / 2} />
        </g>
      ))}
    </>
  );
}

function SequenceSvg({ m, uid }: { m: Seq; uid: string }) {
  return (
    <>
      <Arrow id={`${uid}-a`} />
      {m.participants.map((p) => (
        <g key={p.id}>
          <line
            x1={p.center}
            x2={p.center}
            y1={m.lifelineTop}
            y2={m.lifelineBottom}
            className={LINE}
            strokeDasharray="3 3"
          />
          <rect
            x={p.x}
            y={p.y}
            width={p.w}
            height={p.h}
            className={`${LINE} fill-background`}
            strokeWidth={1.5}
          />
          <Lines text={p.label} x={p.center} y={p.y + p.h / 2} />
        </g>
      ))}
      {m.notes.map((n, i) => (
        <g key={`n${i}`}>
          <rect x={n.x} y={n.y} width={n.w} height={n.h} className={`${LINE} fill-muted`} />
          <Lines text={n.text} x={n.x + n.w / 2} y={n.y + n.h / 2} />
        </g>
      ))}
      {m.messages.map((msg, i) => {
        const dash = msg.style === 'dotted' ? '4 4' : undefined;
        const end = msg.head === 'none' ? undefined : `url(#${uid}-a)`;
        return (
          <g key={`m${i}`}>
            {msg.self ? (
              <polyline
                points={`${msg.x1},${msg.y} ${msg.x1 + 32},${msg.y} ${msg.x1 + 32},${msg.y + 16} ${msg.x1},${msg.y + 16}`}
                fill="none"
                className={LINE}
                strokeDasharray={dash}
                markerEnd={end}
              />
            ) : (
              <line
                x1={msg.x1}
                x2={msg.x2}
                y1={msg.y}
                y2={msg.y}
                className={LINE}
                strokeDasharray={dash}
                markerEnd={end}
              />
            )}
            <Lines
              text={msg.text}
              x={msg.self ? msg.x1 + 40 : (msg.x1 + msg.x2) / 2}
              y={msg.y - 10}
              anchor={msg.self ? 'start' : 'middle'}
            />
          </g>
        );
      })}
    </>
  );
}

const CELL = 24;
const LANE = 28;
const NAME_W = 120;

function runPath(r: Timing['lanes'][number]['runs'][number], y: number, step: number) {
  const x0 = NAME_W + r.start * step;
  const x1 = NAME_W + (r.start + r.len) * step;
  const hi = y + 4;
  const lo = y + LANE - 8;
  const mid = (hi + lo) / 2;
  switch (r.state) {
    case '1':
    case 'h':
    case 'H':
    case 'u':
      return { d: `M${x0},${hi} H${x1}`, box: false };
    case '0':
    case 'l':
    case 'L':
    case 'd':
      return { d: `M${x0},${lo} H${x1}`, box: false };
    case 'z':
      return { d: `M${x0},${mid} H${x1}`, box: false };
    case 'p':
    case 'P':
    case 'n':
    case 'N': {
      const up = r.state.toLowerCase() === 'p';
      let d = '';
      for (let c = 0; c < r.len; c++) {
        const a = x0 + c * step;
        const h = a + step / 2;
        d += up
          ? `M${a},${lo} V${hi} H${h} V${lo} H${a + step} `
          : `M${a},${hi} V${lo} H${h} V${hi} H${a + step} `;
      }
      return { d, box: false };
    }
    default:
      return { d: `M${x0},${hi} H${x1} M${x0},${lo} H${x1}`, box: true };
  }
}

function TimingSvg({ m }: { m: Timing }) {
  const step = CELL * m.hscale;
  const top = m.head ? 24 : 4;
  return (
    <>
      {m.head && <Lines text={m.head} x={NAME_W + (m.cycles * step) / 2} y={12} />}
      {m.lanes.map((lane, i) => {
        const y = top + i * LANE;
        return (
          <g key={i}>
            <Lines text={lane.name} x={NAME_W - 8} y={y + LANE / 2} anchor="start" />
            {lane.runs.map((r, j) => {
              const p = runPath(r, y, step);
              return (
                <g key={j}>
                  <path d={p.d} fill="none" className={LINE} strokeWidth={1.5} />
                  {p.box && r.state === 'x' && (
                    <rect
                      x={NAME_W + r.start * step}
                      y={y + 4}
                      width={r.len * step}
                      height={LANE - 12}
                      className="fill-muted"
                    />
                  )}
                  {r.label && (
                    <Lines
                      text={r.label}
                      x={NAME_W + (r.start + r.len / 2) * step}
                      y={y + LANE / 2 - 2}
                    />
                  )}
                  {r.gaps?.map((g) => (
                    <line
                      key={g}
                      x1={NAME_W + g * step}
                      x2={NAME_W + g * step}
                      y1={y}
                      y2={y + LANE - 4}
                      className={LINE}
                      strokeDasharray="2 2"
                    />
                  ))}
                </g>
              );
            })}
          </g>
        );
      })}
      {m.foot && (
        <Lines
          text={m.foot}
          x={NAME_W + (m.cycles * step) / 2}
          y={top + m.lanes.length * LANE + 12}
        />
      )}
    </>
  );
}

/** The natural size of a drawn model, in CSS pixels. */
export function modelSize(m: ViewerModel): { width: number; height: number } | null {
  switch (m.kind) {
    case 'math':
      return null;
    case 'timing':
      return {
        width: NAME_W + m.cycles * CELL * m.hscale + 16,
        height: (m.head ? 24 : 4) + m.lanes.length * LANE + (m.foot ? 28 : 8),
      };
    default:
      return { width: m.width, height: m.height };
  }
}

/** One model; `alt` is its text alternative, `scale` its zoom (null: fit the frame). */
export function ModelView({
  model,
  alt,
  uid,
  scale,
}: {
  model: ViewerModel;
  alt: string;
  uid: string;
  scale: number | null;
}) {
  if (model.kind === 'math')
    return (
      <div className="overflow-x-auto" style={{ fontSize: `${18 * (scale ?? 1)}px` }}>
        <MathEl node={{ ...model.tree, a: { ...model.tree.a, display: 'block' } }} />
        <p className="sr-only">{alt}</p>
      </div>
    );
  const size = modelSize(model);
  if (!size) return null;
  return (
    <svg
      role="img"
      aria-label={alt}
      viewBox={`0 0 ${size.width} ${size.height}`}
      width={scale === null ? '100%' : Math.round(size.width * scale)}
      className="block max-w-none text-foreground"
      preserveAspectRatio="xMinYMin meet"
    >
      {model.kind === 'flowchart' ? (
        <FlowchartSvg m={model} uid={uid} />
      ) : model.kind === 'sequence' ? (
        <SequenceSvg m={model} uid={uid} />
      ) : (
        <TimingSvg m={model} />
      )}
    </svg>
  );
}
