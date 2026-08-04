import { io } from "socket.io-client";

// `auth` is a function (not a frozen object) so the token is read fresh on
// every connect/reconnect. A plain object would be evaluated once at module
// load — before the Google OAuth redirect ever writes the token to
// localStorage — permanently locking in a missing token on first login.
export const socket = io("http://localhost:4000", {
  autoConnect: false,
  auth: (cb) => cb({ token: localStorage.getItem("codedrive_token") }),
});
