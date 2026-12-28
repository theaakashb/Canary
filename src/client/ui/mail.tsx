// The fields of an email channel, in the monitor form and in the bulk dialog.

import type { MailValues, Problems } from "../lib/form.ts";
import { TextField } from "./fields.tsx";

export function MailFields({ id, value, problems, passwordPlaceholder, onInput }: {
  /** Before each field's name, as in `f-mailHost`. */
  id: string;
  value: MailValues;
  problems: Problems;
  passwordPlaceholder?: string;
  onInput(field: keyof MailValues, text: string): void;
}) {
  const field = (name: keyof MailValues) => ({ id: `${id}-${name}`, value: value[name], problem: problems[name], onInput: (text: string) => onInput(name, text) });
  return (
    <>
      <div class="cn-field-row">
        <TextField {...field("mailHost")} label="Mail server" inputMode="url" mono hint="The SMTP server of your mail provider, as in mail.example.com." />
        <TextField {...field("mailPort")} label="Mail port" inputMode="numeric" mono hint="465 is encrypted from the start. Any other port uses STARTTLS. Without encryption Canary sends nothing." />
      </div>
      <div class="cn-field-row">
        <TextField {...field("mailUser")} label="Mail user name" secret placeholder="Optional" hint="Often your full email address. Leave it empty if the server needs no sign-in." />
        <TextField {...field("mailPass")} label="Mail password" type="password" placeholder={passwordPlaceholder} hint="Many providers want an app password here. Canary never shows a saved password again." />
      </div>
      <div class="cn-field-row">
        <TextField {...field("mailFrom")} label="From" inputMode="email" hint="An address this account may send from." />
        <TextField {...field("mailTo")} label="To" inputMode="email" hint="One address." />
      </div>
    </>
  );
}
