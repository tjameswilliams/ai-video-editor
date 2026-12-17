import type { ReactNode } from "react";
import { useMenuPosition } from "../../lib/useMenuPosition";

/**
 * A `fixed` popup anchored at (x, y) that keeps itself inside the viewport -
 * see useMenuPosition. Use this for menus written inline in a parent's JSX
 * (where a hook can't be called conditionally); components with their own file
 * can call useMenuPosition directly.
 */
export function PositionedMenu({
  x,
  y,
  className,
  children,
  onClick,
  onMouseLeave,
  onContextMenu,
}: {
  x: number;
  y: number;
  className?: string;
  children: ReactNode;
  onClick?: (e: React.MouseEvent) => void;
  onMouseLeave?: (e: React.MouseEvent) => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  const { ref, style } = useMenuPosition<HTMLDivElement>(x, y);
  return (
    <div
      ref={ref}
      className={className}
      style={style}
      onClick={onClick}
      onMouseLeave={onMouseLeave}
      onContextMenu={onContextMenu}
    >
      {children}
    </div>
  );
}
