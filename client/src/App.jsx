import React, { useEffect, useState } from "react";
import { socket } from "./socket.js";
import LandingScreen from "./components/LandingScreen.jsx";
import { CreateRoomScreen, JoinRoomScreen, WaitingScreen } from "./components/EntryScreens.jsx";
import RoomScreen from "./components/RoomScreen.jsx";

export default function App() {
  const [screen, setScreen] = useState("landing");
  const [roomData, setRoomData] = useState({
    roomId:   "",
    passcode: "",
    userName: "",
    isHost:   false,
    code:     "",
    language: "javascript",
    users:    {},
  });
  const [landingMessage, setLandingMessage] = useState("");

  useEffect(() => {
    socket.connect();

    socket.on("room:joined", (state) => {
      setRoomData((prev) => ({
        ...prev,
        roomId:   state.roomId,
        code:     state.code,
        language: state.language,
        users:    state.users,
        isHost:   state.isHost ?? prev.isHost,
      }));
      setScreen("room");
    });

    socket.on("room:denied", ({ message }) => {
      setLandingMessage(message);
      setScreen("landing");
    });

    socket.on("room:kicked", ({ message }) => {
      setLandingMessage(message);
      setScreen("landing");
    });

    return () => {
      socket.off("room:joined");
      socket.off("room:denied");
      socket.off("room:kicked");
    };
  }, []);

  function goToCreate()  { setLandingMessage(""); setScreen("creating"); }
  function goToJoin()    { setLandingMessage(""); setScreen("joining");  }
  function goToLanding() { setLandingMessage(""); setScreen("landing");  }

  function onRoomCreated({ roomId, passcode, userName }) {
    setRoomData((prev) => ({ ...prev, roomId, passcode, userName, isHost: true }));
    setScreen("room");
  }

  function onJoinRequested({ roomId, userName }) {
    setRoomData((prev) => ({ ...prev, roomId, userName, isHost: false }));
    setScreen("waiting");
  }

  if (screen === "landing")  return <LandingScreen message={landingMessage} onCreate={goToCreate} onJoin={goToJoin} />;
  if (screen === "creating") return <CreateRoomScreen onBack={goToLanding} onRoomCreated={onRoomCreated} />;
  if (screen === "joining")  return <JoinRoomScreen onBack={goToLanding} onJoinRequested={onJoinRequested} />;
  if (screen === "waiting")  return <WaitingScreen roomId={roomData.roomId} userName={roomData.userName} onBack={goToLanding} />;
  if (screen === "room")     return <RoomScreen roomData={roomData} setRoomData={setRoomData} onLeave={goToLanding} />;
  return null;
}
