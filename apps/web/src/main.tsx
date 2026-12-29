import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
// Latin subsets only: the smaller ones would be inlined as data: URIs, which font-src 'self' blocks.
// latin-ext comes first so that latin is tried first.
import "@fontsource/inter/latin-ext-400.css";
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-ext-500.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-ext-600.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/inter/latin-ext-700.css";
import "@fontsource/inter/latin-700.css";
import "@fontsource/inter/latin-ext-800.css";
import "@fontsource/inter/latin-800.css";
import "@fontsource/jetbrains-mono/latin-ext-400.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-ext-500.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-ext-600.css";
import "@fontsource/jetbrains-mono/latin-600.css";
import "@fontsource/jetbrains-mono/latin-ext-700.css";
import "@fontsource/jetbrains-mono/latin-700.css";
import "@fontsource/jetbrains-mono/latin-ext-800.css";
import "@fontsource/jetbrains-mono/latin-800.css";
import "@elodev/ui/tokens.css";
import "@xyflow/react/dist/style.css";
import "./styles/web.css";
import "./styles/pages.css";
import ErrorBoundary from "./components/ErrorBoundary";
import App from "./App";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </ErrorBoundary>
  </React.StrictMode>,
);
