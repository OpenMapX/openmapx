import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormHelperText from "@mui/material/FormHelperText";
import FormLabel from "@mui/material/FormLabel";
import Radio from "@mui/material/Radio";
import RadioGroup from "@mui/material/RadioGroup";
import { useTranslations } from "next-intl";

export type Access = "same" | "changed";

/** Whether new credentials open the same account. Another one ends the approvals that rest on it. */
export function AccessChoice({
  value,
  onChange,
  approved,
  disabled,
}: {
  value: Access | null;
  onChange: (value: Access) => void;
  /** The feeds whose approval ends with another account. */
  approved: readonly string[];
  disabled: boolean;
}) {
  const t = useTranslations("adminConditions");
  return (
    <FormControl component="fieldset" required disabled={disabled}>
      <FormLabel component="legend">{t("access.question")}</FormLabel>
      <RadioGroup value={value ?? ""} onChange={(event) => onChange(event.target.value as Access)}>
        <FormControlLabel value="same" control={<Radio />} label={t("access.same")} />
        <FormControlLabel value="changed" control={<Radio />} label={t("access.changed")} />
      </RadioGroup>
      <FormHelperText sx={{ mx: 0 }}>
        {t("access.help", { count: approved.length, feeds: approved.join(", ") })}
      </FormHelperText>
    </FormControl>
  );
}
