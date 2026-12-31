// Google sign-in. Both ways end with a Google ID token that our server checks (POST /api/auth/google).
//  - Android app: the phone's own account picker (Google refuses sign-in pages inside app web views).
//  - Website: Google's popup, through a separate Firebase app so the game's own Firebase session is left alone.
const FB = 'https://www.gstatic.com/firebasejs/11.0.2/';
const native = () => !!window.Capacitor?.isNativePlatform?.();
const plugin = () => window.Capacitor?.Plugins?.FirebaseAuthentication;
// Newer Android app: its own sign-in, silent for returning players (android-wrappers/shared/signin).
const CLIENT_ID = '649205795156-up7svm7qan80v0ddbi079205287oj6dc.apps.googleusercontent.com';
const shell = () => (native() ? window.Capacitor.Plugins?.BaniantreeSignIn : null);
let ready = null;

/** Android app, nobody signed in: a token without being asked, or null (first time, Google shows its one-tap sheet once). */
export async function autoGoogleToken() {
  try { return (await shell()?.signIn({ clientId: CLIENT_ID, auto: true }))?.idToken || null; } catch { return null; }
}

/** 'ok', or 'update' for an app version from before sign-in was added. */
export const googleSupport = () => (native() && !plugin() && !shell() ? 'update' : 'ok');

/** Load the popup code early: browsers block popups that open too long after the tap. */
export function warmGoogle(cfg) {
  if (native() || !cfg) return null;
  return (ready ??= (async () => {
    const [{ initializeApp }, A] = await Promise.all([import(FB + 'firebase-app.js'), import(FB + 'firebase-auth.js')]);
    const auth = A.initializeAuth(initializeApp(cfg, 'google-sign-in'), { persistence: A.inMemoryPersistence, popupRedirectResolver: A.browserPopupRedirectResolver });
    return { A, auth };
  })().catch((e) => { ready = null; throw e; }));
}

/** Resolves to an ID token, or null when the player closed the picker. */
export async function googleToken(cfg) {
  try {
    if (shell()) return (await shell().signIn({ clientId: CLIENT_ID })).idToken || null;
    if (native()) {
      const r = await plugin().signInWithGoogle({});
      if (!r?.credential?.idToken) throw new Error('no_token');
      return r.credential.idToken;
    }
    const { A, auth } = await warmGoogle(cfg);
    const provider = new A.GoogleAuthProvider(); provider.setCustomParameters({ prompt: 'select_account' });
    const token = A.GoogleAuthProvider.credentialFromResult(await A.signInWithPopup(auth, provider))?.idToken;
    A.signOut(auth).catch(() => {});
    if (!token) throw new Error('no_token');
    return token;
  } catch (e) {
    if (/cancel|closed-by-user|popup-closed|12501/i.test(`${e?.code} ${e?.message}`)) return null;
    throw e;
  }
}
/** Forget the chosen account in the app, so the next sign-in asks again. */
export function googleSignOut() { shell()?.signOut().catch(() => {}); if (native()) plugin()?.signOut?.({}).catch?.(() => {}); }
