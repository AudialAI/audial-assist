// Draws one of Audial's icons (paths.ts) in the text colour. It is hidden from screen readers unless it has a title.
import { ICONS, type IconName } from "./paths";

export function Icon({ name, size = 16, title }: { name: IconName; size?: number; title?: string }) {
  return (
    <svg className={`icon-svg icon-${name}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" focusable="false"
      aria-hidden={title ? undefined : true} role={title ? "img" : undefined}>
      {title && <title>{title}</title>}
      {ICONS[name].nodes.map(([tag, attrs], i) => {
        const T = tag;
        return <T key={i} {...attrs} />;
      })}
    </svg>
  );
}
