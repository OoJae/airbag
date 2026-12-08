"use client";

import { usePathname } from "next/navigation";

/**
 * Page changes inside the app: a dashed crash-yellow barrier sweeps across the top while the new page
 * rises 10 px into place (globals.css `.route-barrier`, `.route-page`; off for reduced motion).
 * Keyed by path, so it plays once per navigation and never on in-page updates.
 */
export function RouteTransition({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  return (
    <div key={path} className="route-page">
      <span className="route-barrier" aria-hidden />
      {children}
    </div>
  );
}
