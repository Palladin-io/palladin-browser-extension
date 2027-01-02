/** The name of an Agent or Entry; it opens the target only when the target is known. */
export function NameLink({ name, onOpen }: { name: string; onOpen?: (() => void) | undefined }): React.JSX.Element {
  return onOpen ? <button type="button" className="name-link" onClick={onOpen}>{name}</button> : <>{name}</>;
}
