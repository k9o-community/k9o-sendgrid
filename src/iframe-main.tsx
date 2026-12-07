/** Entry of the Console iframe (index.html -> here): connects to the Console, then renders the view for the Console's route. */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { InstallWizard, AccountStateDashboard, _resolveRoute } from "./console.tsx";
import { createHost, type Host } from "./ui/host.ts";
import "./ui/ui.css";

const host = createHost();
const el = document.getElementById("root");

function App({ host }: { host: Host }) {
  const [route, setRoute] = useState(() => host.route());
  useEffect(() => {
    setRoute(host.route());
    return host.onRoute(setRoute);
  }, [host]);
  const { view, params } = _resolveRoute(route);
  const props = { host, params, searchParams: new URLSearchParams(window.location.search) };
  return view === "install" ? <InstallWizard {...props} /> : <AccountStateDashboard key={params["account_id"] ?? ""} {...props} />;
}

if (el) {
  const root = createRoot(el);
  // Render once the Console has sent its context: until then there is no origin to talk to.
  void host.whenReady().then(() => {
    root.render(<App host={host} />);
  });
}
