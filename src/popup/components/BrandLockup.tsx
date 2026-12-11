import brandLogoUrl from "../../../icons/logo-source.png";

export function BrandLockup(): React.JSX.Element {
  return (
    <div className="brand-lockup cv-brand-lockup">
      <img className="brand-logo cv-brand-logo" src={brandLogoUrl} alt="" aria-hidden="true" />
      <h1 className="wordmark cv-brand-wordmark" aria-label="Palladin.io">
        <span>Palladin</span><span className="wordmark-tld cv-brand-tld">.io</span>
      </h1>
    </div>
  );
}
