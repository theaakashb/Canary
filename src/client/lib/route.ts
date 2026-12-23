// The page's addresses. Each screen has its own, so it can be linked and
// reloaded; one monitor opens as a side page over the list.

export type Route =
  | { page: "monitors"; open?: string }
  | { page: "add"; kind: "pull" | "push" }
  | { page: "edit"; id: string }
  | { page: "alerts" }
  | { page: "settings" }
  | { page: "missing" };

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function parseRoute(pathname: string, search = ""): Route {
  const path = pathname.replace(/\/+$/, "") || "/";
  const q = new URLSearchParams(search);
  if (path === "/") return { page: "monitors" };
  if (path === "/alerts") return { page: "alerts" };
  if (path === "/settings") return { page: "settings" };
  if (path === "/add") return { page: "add", kind: q.get("type") === "push" ? "push" : "pull" };
  const parts = path.split("/").slice(1).map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return "";
    }
  });
  if (parts[0] === "monitors" && parts.length === 2 && ID.test(parts[1])) return { page: "monitors", open: parts[1] };
  if (parts[0] === "monitors" && parts.length === 3 && parts[2] === "edit" && ID.test(parts[1])) return { page: "edit", id: parts[1] };
  return { page: "missing" };
}

export function href(route: Route): string {
  switch (route.page) {
    case "monitors":
      return route.open ? `/monitors/${encodeURIComponent(route.open)}` : "/";
    case "add":
      return route.kind === "push" ? "/add?type=push" : "/add";
    case "edit":
      return `/monitors/${encodeURIComponent(route.id)}/edit`;
    case "alerts":
      return "/alerts";
    case "settings":
      return "/settings";
    case "missing":
      return "/";
  }
}

/** Which header link is the current page. */
export function section(route: Route): "monitors" | "alerts" | "settings" | undefined {
  if (route.page === "monitors") return "monitors";
  if (route.page === "alerts" || route.page === "settings") return route.page;
  return undefined;
}
