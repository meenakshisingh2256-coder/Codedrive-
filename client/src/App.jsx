import React, { useEffect, useState } from "react";
import { socket } from "./socket.js";
import LoginScreen from "./components/LoginScreen.jsx";
import Dashboard from "./components/Dashboard.jsx";
import { JoinRoomScreen, WaitingScreen } from "./components/EntryScreens.jsx";
import RoomScreen from "./components/RoomScreen.jsx";

const API_URL = "http://localhost:4000";

export default function App() {
  // "checking" | "login" | "dashboard" | "joining" | "waiting" | "room"
  const [screen, setScreen] = useState("checking");
  const [user, setUser]     = useState(null);
  const [joinPrefill, setJoinPrefill] = useState(null); // { roomId, passcode } from a ?join= link
  const [roomData, setRoomData] = useState({
    roomId:   "",
    passcode: "",
    userName: "",
    isHost:   false,
    files:    { "main.js": { content: "", language: "javascript" } },
    users:    {},
    snapshots: [],
  });
  const [landingMessage, setLandingMessage] = useState("");

  // ─── Auth bootstrap ─────────────────────────────────────────────────────────
  // Order matters: a Google redirect (?token=) always takes the token; a
  // shareable invite link (?join=&pass=) always routes to the join screen,
  // whether or not the visitor is signed in.
  useEffect(() => {
    const url        = new URL(window.location.href);
    const urlToken   = url.searchParams.get("token");
    const joinRoomId = url.searchParams.get("join");
    const joinPass   = url.searchParams.get("pass");
    let urlChanged   = false;

    if (urlToken) {
      localStorage.setItem("codedrive_token", urlToken);
      url.searchParams.delete("token");
      urlChanged = true;
    }
    if (joinRoomId) {
      setJoinPrefill({ roomId: joinRoomId.toUpperCase(), passcode: (joinPass ?? "").toUpperCase() });
      url.searchParams.delete("join");
      url.searchParams.delete("pass");
      urlChanged = true;
    }
    if (urlChanged) {
      window.history.replaceState({}, "", url.pathname + url.search);
    }

    const token = localStorage.getItem("codedrive_token");
    if (!token) {
      setScreen(joinRoomId ? "joining" : "login");
      return;
    }

    fetch(`${API_URL}/auth/me`, { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => { if (!res.ok) throw new Error("invalid token"); return res.json(); })
      .then(({ user: u }) => {
        setUser(u);
        setScreen(joinRoomId ? "joining" : "dashboard");
      })
      .catch(() => {
        localStorage.removeItem("codedrive_token");
        setScreen(joinRoomId ? "joining" : "login");
      });
  }, []);

  // ─── Socket lifecycle ───────────────────────────────────────────────────────
  useEffect(() => {
    socket.connect();

    socket.on("room:joined", (state) => {
      setRoomData((prev) => ({
        ...prev,
        roomId:    state.roomId,
        files:     state.files    ?? { "main.js": { content: "", language: "javascript" } },
        users:     state.users    ?? {},
        snapshots: state.snapshots ?? [],
        isHost:    state.isHost   ?? prev.isHost,
      }));
      setScreen("room");
    });

    socket.on("room:denied", ({ message }) => { setLandingMessage(message); setScreen(user ? "dashboard" : "login"); });
    socket.on("room:kicked", ({ message }) => { setLandingMessage(message); setScreen(user ? "dashboard" : "login"); });

    return () => {
      socket.off("room:joined");
      socket.off("room:denied");
      socket.off("room:kicked");
    };
  }, [user]);

  function goHome() { setLandingMessage(""); setScreen(user ? "dashboard" : "login"); }

  function onRoomCreated({ roomId, passcode, userName }) {
    setRoomData((prev) => ({ ...prev, roomId, passcode, userName, isHost: true }));
    setScreen("room");
  }

  function onJoinRequested({ roomId, userName }) {
    setRoomData((prev) => ({ ...prev, roomId, userName, isHost: false }));
    setScreen("waiting");
  }

  // Opening a project from the dashboard: owners rejoin as host instantly,
  // members go through the normal approval flow (same as any passcode join).
  function onOpenProject(project) {
    const isOwner = project.ownerId === user.id;
    setRoomData((prev) => ({
      ...prev,
      roomId:   project.roomId,
      passcode: project.passcode,
      userName: user.name,
      isHost:   isOwner,
    }));
    if (isOwner) {
      socket.emit("room:host_rejoin", { roomId: project.roomId, passcode: project.passcode, userName: user.name });
    } else {
      socket.emit("room:request_join", { roomId: project.roomId, passcode: project.passcode, userName: user.name });
      setScreen("waiting");
    }
  }

  function handleLogout() {
    const token = localStorage.getItem("codedrive_token");
    fetch(`${API_URL}/auth/logout`, {
      method:  "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }).catch(() => {});
    localStorage.removeItem("codedrive_token");
    setUser(null);
    setLandingMessage("");
    setScreen("login");
  }

  if (screen === "checking") {
    return (
      <div className="landing-shell">
        <div className="landing-card waiting-card">
          <div className="waiting-spinner" />
        </div>
      </div>
    );
  }

  if (screen === "login") return <LoginScreen message={landingMessage} />;

  if (screen === "dashboard") {
    return (
      <Dashboard
        user={user}
        onLogout={handleLogout}
        onOpenProject={onOpenProject}
        onRoomCreated={onRoomCreated}
      />
    );
  }

  if (screen === "joining") {
    return (
      <JoinRoomScreen
        onBack={goHome}
        onJoinRequested={onJoinRequested}
        initialRoomId={joinPrefill?.roomId ?? ""}
        initialPasscode={joinPrefill?.passcode ?? ""}
      />
    );
  }

  if (screen === "waiting") return <WaitingScreen roomId={roomData.roomId} userName={roomData.userName} onBack={goHome} />;
  if (screen === "room")    return <RoomScreen roomData={roomData} setRoomData={setRoomData} onLeave={goHome} />;
  return null;
}
