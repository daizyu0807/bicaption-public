/** The only on/off control in the main window. */
export function Switch({ checked, onChange, id, label, labelledBy, disabled }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  id?: string;
  label?: string;
  labelledBy?: string;
  disabled?: boolean;
}) {
  return (
    <input
      type="checkbox"
      role="switch"
      className="ui-switch"
      id={id}
      checked={checked}
      disabled={disabled}
      aria-label={label}
      aria-labelledby={labelledBy}
      onChange={(event) => onChange(event.target.checked)}
    />
  );
}
