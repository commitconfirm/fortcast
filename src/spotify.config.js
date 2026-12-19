// The Spotify app shipped with the site. A Client ID is public by design in the PKCE flow (it is sent in the login
// URL); there is no client secret anywhere in this app.
//
// Empty: every visitor brings their own Client ID, as described on /setup and /faq.
// Set to a 32-character Client ID: the site uses this one for every visitor. The panels then ask for no Client ID, the
// build drops the /setup link and the Client ID question on /faq, turns /setup into a short note, and the privacy policy describes
// the shared app. Register https://fortcast.app/callback (and http://127.0.0.1:9090/callback for development) as
// redirect URIs on that Spotify app. A value that is not a valid Client ID stops the build.
//
// VITE_SPOTIFY_CLIENT_ID in .env.local is a development convenience only: while this value is empty, the dev server
// fills it into the Client ID field. When this value is set it wins everywhere, in development and in production, and
// the env value is ignored. A production build never uses the env value.
export const SPOTIFY_CLIENT_ID = '0a42bc4a6be24c03bc32e911a72ff620';
