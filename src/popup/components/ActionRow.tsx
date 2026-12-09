import type { ReactNode } from "react";

export function ActionRow({ children }: { children: ReactNode }): React.JSX.Element {
  return <div className="cv-action-row">{children}</div>;
}
