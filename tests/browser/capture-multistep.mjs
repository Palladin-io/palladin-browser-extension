export function multistepPage(url) {
  const mode = url.searchParams.get('mode')
  const kind = url.searchParams.get('kind')
  const step = url.pathname.split('/').at(-1)
  const field = (step) => step === 'email'
    ? '<label>Email<input type="email" autocomplete="email" name="email"></label>'
    : step === 'code' ? '<label>Verification code<input autocomplete="one-time-code" name="code"></label>'
      : `<label>Password<input type="password" autocomplete="${kind === 'login' ? 'current-password' : 'new-password'}" name="password"></label>`
  const next = { email: 'code', code: 'password', password: 'complete' }
  const form = (step) => `<form method="post" action="/multistep/${next[step]}?${url.searchParams}">${field(step)}<button>Continue</button></form>`
  // The same SPA form is reused; success need not include a role=status message.
  return `<!doctype html><html><body><h1>Multi-step account</h1>
    ${step === 'complete' ? '<h2>Welcome</h2>' : form(step)}
    ${mode === 'spa' && step !== 'complete' ? `<script>
      let step = 'email';
      const fields = ${JSON.stringify({ code: field('code'), password: field('password') })};
      document.querySelector('form').addEventListener('submit', event => {
        event.preventDefault();
        step = ({ email: 'code', code: 'password', password: 'complete' })[step];
        if (step === 'complete') document.querySelector('form').innerHTML = '<label>First name<input autocomplete="given-name"></label><button>Continue</button>';
        else document.querySelector('form').innerHTML = fields[step] + '<button>Continue</button>';
      });
    </script>` : ''}</body></html>`
}

/** Synthetic model: the account and the password live in separate documents and a refused password reloads with an error. */
export function passwordRetryPage(url) {
  const step = url.pathname.split('/').at(-1)
  const refused = url.searchParams.has('refused')
  const body = step === 'email'
    ? '<form method="post" action="/retry/password"><label>Email<input type="email" autocomplete="email" name="email"></label><button>Continue</button></form>'
    : step === 'password' ? `${refused ? '<div role="alert">Your password is incorrect</div>' : ''}
      <form method="post" action="${refused || url.searchParams.has('remembered') ? '/retry/complete' : '/retry/password?refused=1'}">
        <input type="hidden" name="email" value="remembered"><label>Password<input type="password" autocomplete="current-password" name="password"></label>
        <button>Sign in</button></form>`
      : '<h2>Welcome</h2>'
  return `<!doctype html><html><body><h1>Account with a separate password page</h1>${body}</body></html>`
}
