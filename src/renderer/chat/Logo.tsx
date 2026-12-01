// The app's mark (the icon's mirrored waveform bars), drawn inline so it stays sharp at any size.
import { useId } from "react";

const BARS = [3, 6, 9.5, 6, 3, 6, 9.5, 6, 3]; // each bar's length above (and below) the centre line

export function Logo({ size = 18 }: { size?: number }) {
  const id = "logo-" + useId().replace(/[^\w-]/g, ""); // a plain id: it goes in url(#…)
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 22 22" aria-hidden focusable="false">
      <defs>
        <linearGradient id={id} x1="0" y1="1" x2="0" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#56c6e8" />
          <stop offset="0.5" stopColor="#6fd486" />
          <stop offset="1" stopColor="#56c6e8" />
        </linearGradient>
      </defs>
      {BARS.map((h, i) => {
        const x = 0.4 + i * 2.4;
        return (
          <g key={i} fill={`url(#${id})`}>
            <rect x={x} y={10.6 - h} width={1.6} height={h} rx={0.8} />
            <rect x={x} y={11.4} width={1.6} height={h} rx={0.8} />
          </g>
        );
      })}
    </svg>
  );
}
