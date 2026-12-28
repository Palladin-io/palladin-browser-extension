const BIDI_CONTROLS = /[؜‎‏‪-‮⁦-⁩]/g;

/** Text an Agent or a server chose, without direction controls, for places that take a string. */
export const plainText = (text: string): string => text.replace(BIDI_CONTROLS, '');

/** Text an Agent or a server chose. Isolated, so it cannot run into the text around it and read as another address. */
export function SuppliedText({ children }: { children: string }): React.JSX.Element {
  return <bdi>{plainText(children)}</bdi>;
}
