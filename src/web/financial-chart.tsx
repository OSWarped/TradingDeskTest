import { useRef, useState } from 'react';
import type { Payload } from '../core/contracts/operational-api.js';

type Bar = Payload<'market/bars'>['bars'][number];
export function Candles({ bars }: { bars: readonly Bar[] }) {
  // M01 validates strict chronological order within each provider page.
  const [windowSize, setWindowSize] = useState(bars.length);
  const [offset, setOffset] = useState(0);
  const [point, setPoint] = useState<number>();
  const drag = useRef<{ x: number; offset: number } | null>(null);
  const count = Math.min(bars.length, windowSize);
  const first = Math.min(offset, bars.length - count);
  const visible = bars.slice(first, first + count);
  const max = Math.max(...visible.map((b) => Number(b.high)));
  const min = Math.min(...visible.map((b) => Number(b.low)));
  const volume = Math.max(1, ...visible.map((b) => Number(b.volume)));
  const y = (price: string) => 12 + ((max - Number(price)) / (max - min || 1)) * 145;
  const width = 640 / count;
  const pan = (next: number) => {
    setOffset(Math.max(0, Math.min(bars.length - count, next)));
    setPoint(undefined);
  };
  const selected = point === undefined ? undefined : visible[point];
  const xPoint = 10 + ((point ?? 0) + 0.5) * width;
  const priceLabel = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 7 });
  if (!Number.isFinite(max - min) || !Number.isFinite(volume))
    return (
      <div role="status">
        <p>Chart scale unavailable for these source values.</p>
        <ul>
          {visible.map((bar) => (
            <li key={bar.observedAt}>{barLabel(bar)}</li>
          ))}
        </ul>
      </div>
    );
  return (
    <div className="terminal-chart">
      <div className="chart-toolbar">
        <button
          type="button"
          className="secondary"
          disabled={count <= 1}
          onClick={() => {
            setWindowSize(Math.max(1, Math.ceil(count / 2)));
            setPoint(undefined);
          }}
        >
          Zoom in
        </button>
        <button
          type="button"
          className="secondary"
          disabled={count >= bars.length}
          onClick={() => {
            setWindowSize(Math.min(bars.length, count * 2));
            setPoint(undefined);
          }}
        >
          Zoom out
        </button>
        <button
          type="button"
          className="secondary"
          disabled={first === 0}
          onClick={() => {
            pan(first - Math.max(1, Math.floor(count / 3)));
          }}
        >
          Earlier
        </button>
        <button
          type="button"
          className="secondary"
          disabled={first + count >= bars.length}
          onClick={() => {
            pan(first + Math.max(1, Math.floor(count / 3)));
          }}
        >
          Later
        </button>
        <span>
          Showing {first + 1}–{first + count} of {bars.length} bars
        </span>
      </div>
      <p className="chart-tooltip" aria-live="polite">
        {selected
          ? barLabel(selected)
          : 'Hover or focus the chart and use the arrow keys to inspect OHLC and volume.'}
      </p>
      <svg
        viewBox="0 0 752 251"
        role="img"
        aria-label="Provider OHLC candles and volume, one mark per returned bar"
        tabIndex={0}
        onFocus={() => {
          setPoint((previous) => previous ?? 0);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          setPoint((previous) =>
            Math.max(
              0,
              Math.min(count - 1, (previous ?? 0) + (event.key === 'ArrowLeft' ? -1 : 1)),
            ),
          );
        }}
        onPointerDown={(event) => {
          if (count === bars.length) return;
          drag.current = { x: event.clientX, offset: first };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onPointerLeave={() => {
          setPoint(undefined);
        }}
        onPointerMove={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          if (!bounds.width) return;
          if (drag.current) {
            pan(
              drag.current.offset +
                Math.round(((drag.current.x - event.clientX) / bounds.width) * count),
            );
            return;
          }
          const x = ((event.clientX - bounds.left) / bounds.width) * 752;
          const index = Math.floor((x - 10) / width);
          setPoint(index >= 0 && index < count ? index : undefined);
        }}
      >
        {[0, 1, 2, 3, 4].map((tick) => {
          const lineY = 12 + (tick * 145) / 4;
          return (
            <line key={tick} x1="10" x2="650" y1={lineY} y2={lineY} className="chart-gridline" />
          );
        })}
        {[0, 1, 2, 3, 4].map((tick) => (
          <text key={tick} x="660" y={16 + (tick * 145) / 4}>
            {priceLabel.format(max - ((max - min) * tick) / 4)}
          </text>
        ))}
        <line className="chart-gridline" x1="10" x2="650" y1="168" y2="168" />
        <text x="660" y="189">
          Volume
        </text>
        {visible.map((bar, index) => {
          const x = 10 + (index + 0.5) * width;
          const color = Number(bar.close) >= Number(bar.open) ? '#47d7a0' : '#ff6b78';
          const height = (Number(bar.volume) / volume) * 44;
          return (
            <g key={bar.observedAt}>
              <title>{barLabel(bar)}</title>
              <line x1={x} x2={x} y1={y(bar.high)} y2={y(bar.low)} stroke={color} />
              <rect
                x={x - width * 0.3}
                width={width * 0.6}
                y={Math.min(y(bar.close), y(bar.open))}
                height={Math.max(1, Math.abs(y(bar.close) - y(bar.open)))}
                fill={color}
              />
              <rect
                x={x - width * 0.3}
                width={width * 0.6}
                y={215 - height}
                height={height}
                fill={color}
                opacity=".6"
              />
            </g>
          );
        })}
        {visible[0] && (
          <text x="10" y="236">
            {visible[0].observedAt.replace('T', ' ').slice(0, 19)} UTC
          </text>
        )}
        {count > 1 && (
          <text x="650" y="236" textAnchor="end">
            {visible.at(-1)?.observedAt.replace('T', ' ').slice(0, 19)} UTC
          </text>
        )}
        {selected && (
          <>
            <line className="chart-crosshair" x1={xPoint} x2={xPoint} y1="8" y2="216" />
            <line
              className="chart-crosshair"
              x1="10"
              x2="650"
              y1={y(selected.close)}
              y2={y(selected.close)}
            />
          </>
        )}
      </svg>
    </div>
  );
}

function barLabel(bar: Bar) {
  return [
    bar.observedAt,
    'O',
    bar.open,
    'H',
    bar.high,
    'L',
    bar.low,
    'C',
    bar.close,
    'V',
    bar.volume,
  ].join(' ');
}
