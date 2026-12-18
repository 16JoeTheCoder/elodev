import React from "react";
import { createRoot } from "react-dom/client";
import "@elodev/ui/tokens.css";
import "@xyflow/react/dist/style.css";
import App from "./App";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
