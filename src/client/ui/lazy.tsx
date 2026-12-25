// A screen whose code is fetched the first time it is opened.
//
// A failed fetch never reloads the page by itself: that could loop, and would
// drop whatever the page still holds, such as a running import. The person
// chooses. After an update the old file names are gone, and a reload is what
// gets the new ones; browsers may also remember a failed import until then.

import type { ComponentType } from "preact";
import { useEffect, useState } from "preact/hooks";

export function lazyScreen<P extends object>(load: () => Promise<ComponentType<P>>) {
  let Loaded: ComponentType<P> | undefined;
  return function LazyScreen(props: P) {
    const [, setDone] = useState(0);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      // The loading title may hold the focus: hand it to the screen's own.
      const show = () => {
        const focused = document.activeElement?.id === "main-title";
        setDone(1);
        if (focused) setTimeout(() => document.getElementById("main-title")?.focus());
      };
      // The file can arrive between this visit's render and its effect.
      if (Loaded) return show();
      let open = true;
      load().then(
        (screen) => {
          Loaded = screen;
          if (open) show();
        },
        (error: unknown) => {
          console.error("Canary: a screen did not load:", error);
          if (open) setFailed(true);
        },
      );
      return () => {
        open = false;
      };
    }, []);
    if (Loaded) return <Loaded {...props} />;
    return (
      <div class="cn-pagehead">
        <div role={failed ? "alert" : "status"}>
          <h1 class="cn-title" id="main-title" tabIndex={-1}>
            {failed ? "This screen did not load" : "Loading"}
          </h1>
          {failed ? (
            <>
              <p class="cn-lead">Check your connection, then reload the page. Canary may also have been updated since you opened it. Reloading stops an import that is still running.</p>
              <div>
                <button type="button" class="cn-btn cn-btn-outline" onClick={() => location.reload()}>
                  Reload page
                </button>
              </div>
            </>
          ) : null}
        </div>
      </div>
    );
  };
}
