// The app's mark (the icon's mirrored waveform bars), drawn inline so it stays sharp at any size, in one colour.
const BARS = [3, 6, 9.5, 6, 3, 6, 9.5, 6, 3]; // each bar's length above (and below) the centre line

export function Logo({ size = 18 }: { size?: number }) {
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 22 22" fill="var(--c-logo)" aria-hidden focusable="false">
      {BARS.map((h, i) => {
        const x = 0.4 + i * 2.4;
        return (
          <g key={i}>
            <rect x={x} y={10.6 - h} width={1.6} height={h} rx={0.8} />
            <rect x={x} y={11.4} width={1.6} height={h} rx={0.8} />
          </g>
        );
      })}
    </svg>
  );
}
