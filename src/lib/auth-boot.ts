// Starts sign-in on a page of a build that has the Supabase values (the layout writes `#auth-config`, JSON, only then, and this script only then).
// A module script in the head, not an island: it starts the store (the chat calls `startAuth` too, as its island can wake before this script
// has loaded) and mounts the one sign-in sheet, and nothing else. It runs once per tab: pages swapped in by the
// ClientRouter keep the sheet's root (`#auth-sheet-root`, `transition:persist` in the layout) and the store.
import { h, render } from "preact";
import { SignInSheet } from "../islands/SignIn.tsx";
import { auth, startAuth } from "./auth.ts";

if (startAuth()) {
  let root = document.getElementById("auth-sheet-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "auth-sheet-root";
    document.body.appendChild(root);
  }
  render(h(SignInSheet, { store: auth }), root);
  // A swapped-in page brings its own <body>: an open sheet still stops it from scrolling.
  document.addEventListener("astro:after-swap", () => document.body.classList.toggle("sheet-open", !!auth.sheet.value));
}
