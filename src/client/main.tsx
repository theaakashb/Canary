import { render } from "preact";
import "./styles/canary.css";
import { applyTheme, followDevice } from "./lib/prefs.ts";
import { App } from "./ui/app.tsx";

applyTheme();
followDevice();
render(<App />, document.getElementById("app")!);
