// The page's addresses. Each screen has its own, so it can be linked and
// reloaded; one monitor opens as a side page over the list.

export type Route =
  | { page: "monitors"; open?: string }
  | { page: "add"; kind: "pull" | "port" | "push" }
  | { page: "edit"; id: string }
  | { page: "alerts" }
  | { page: "settings" }
  | { page: "import" }
  | { page: "maintenance" }
  | { page: "maintenance-new" }
  | { page: "maintenance-edit"; id: string }
  | { page: "missing" };

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function parseRoute(pathname: string, search = ""): Route {
  const path = pathname.replace(/\/+$/, "") || "/";
  const q = new URLSearchParams(search);
  if (path === "/") return { page: "monitors" };
  if (path === "/alerts") return { page: "alerts" };
  if (path === "/settings") return { page: "settings" };
  if (path === "/import") return { page: "import" };
  if (path === "/maintenance") return { page: "maintenance" };
  if (path === "/maintenance/new") return { page: "maintenance-new" };
  if (path === "/add") return { page: "add", kind: q.get("type") === "push" ? "push" : q.get("type") === "port" ? "port" : "pull" };
  const parts = path.split("/").slice(1).map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return "";
    }
  });
  if (parts[0] === "monitors" && parts.length === 2 && ID.test(parts[1])) return { page: "monitors", open: parts[1] };
  if (parts[0] === "monitors" && parts.length === 3 && parts[2] === "edit" && ID.test(parts[1])) return { page: "edit", id: parts[1] };
  if (parts[0] === "maintenance" && parts.length === 3 && parts[2] === "edit" && ID.test(parts[1])) return { page: "maintenance-edit", id: parts[1] };
  return { page: "missing" };
}

export function href(route: Route): string {
  switch (route.page) {
    case "monitors":
      return route.open ? `/monitors/${encodeURIComponent(route.open)}` : "/";
    case "add":
      return route.kind === "pull" ? "/add" : `/add?type=${route.kind}`;
    case "edit":
      return `/monitors/${encodeURIComponent(route.id)}/edit`;
    case "alerts":
      return "/alerts";
    case "settings":
      return "/settings";
    case "import":
      return "/import";
    case "maintenance":
      return "/maintenance";
    case "maintenance-new":
      return "/maintenance/new";
    case "maintenance-edit":
      return `/maintenance/${encodeURIComponent(route.id)}/edit`;
    case "missing":
      return "/";
  }
}

/** Screens that hold a form with typed changes: a refresh must not replace them. */
export function isFormPage(route: Route): boolean {
  return route.page === "add" || route.page === "edit" || route.page === "settings" || route.page === "import" || route.page === "maintenance-new" || route.page === "maintenance-edit";
}

export type SessionAction = "sign-in-page" | "sign-in-dialog";

/**
 * What a 401 does. Only a form that is already open (the person is signed in
 * and has it on screen) gets the sign-in dialog over it; opening or reloading
 * any address while signed out shows the sign-in page, then the page asked for.
 */
export function onUnauthorized(route: Route, signedIn: boolean): SessionAction {
  return signedIn && isFormPage(route) ? "sign-in-dialog" : "sign-in-page";
}

/** Which header link is the current page. */
export function section(route: Route): "monitors" | "maintenance" | "alerts" | "settings" | undefined {
  if (route.page === "monitors") return "monitors";
  if (route.page === "alerts" || route.page === "settings") return route.page;
  if (route.page === "maintenance" || route.page === "maintenance-new" || route.page === "maintenance-edit") return "maintenance";
  return undefined;
}
