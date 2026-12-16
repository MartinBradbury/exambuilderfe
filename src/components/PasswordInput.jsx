import { useCallback } from "react";

export default function PasswordInput({ value, onChange, autoComplete, ...props }) {
  // React 18 mirrors a native input's value prop into its HTML value attribute.
  // Keep state in the form and sync only the live property, preserving the caret.
  const syncValue = useCallback((input) => {
    if (input && input.value !== value) input.value = value;
  }, [value]);

  return (
    <input
      {...props}
      ref={syncValue}
      type="password"
      autoComplete={autoComplete}
      onChange={onChange}
    />
  );
}
