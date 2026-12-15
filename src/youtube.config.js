// The Google OAuth client used by the optional YouTube Music import. A client id is public by design (it is sent in
// the login URL); there is no client secret anywhere in this app. Leave it empty to hide the YouTube Music entry point.
export const YOUTUBE_CLIENT_ID = '498653160197-05cj9fo1d89rbs6nitkunsamnqc2957d.apps.googleusercontent.com';

// The origins whose /callback is registered as a redirect URI with this Google client. The import is offered only on
// these (the production site and local development); on any other origin (a preview) Google would refuse the login, so the entry point is hidden.
export const YOUTUBE_REGISTERED_ORIGINS = ['https://fortcast.app', 'http://127.0.0.1:9090', 'http://localhost:9090'];

// Whether every visitor is offered the import. Google has not yet verified Fortcast's use of the youtube.readonly scope,
// so this is false: the entry point shows only when the page is opened with ?youtube=1 (for Google's reviewer and the
// owner). Set it to true once the verification passes.
export const YOUTUBE_PUBLIC = false;
