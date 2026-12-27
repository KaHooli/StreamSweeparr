"use client";

/** A labelled number picker laid out like `Toggle`, for a setting with a scale. */
export function Choice({
  id,
  title,
  desc,
  value,
  choices,
  label,
  onChange,
}: {
  id: string;
  title: string;
  desc: string;
  value: number;
  choices: number[];
  label: (n: number) => string;
  onChange: (v: number) => void;
}) {
  // A value set through the API need not be one on offer; show it rather than
  // have the select display something that is not in force.
  const options = choices.includes(value) ? choices : [...choices, value].sort((a, b) => a - b);
  return (
    <div className="toggle-line">
      <label className="txt" htmlFor={id}>
        <strong>{title}</strong>
        <span>{desc}</span>
      </label>
      <select
        id={id}
        className="select"
        style={{ width: "auto", flex: "0 0 auto" }}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      >
        {options.map((n) => (
          <option key={n} value={n}>
            {label(n)}
          </option>
        ))}
      </select>
    </div>
  );
}
