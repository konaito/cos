import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.tsx";
import { Launcher } from "./launcher/Launcher.tsx";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {window.location.pathname === "/launcher" ? <Launcher /> : <App />}
  </StrictMode>,
);
