import { useId, type ReactNode } from 'react';
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@ui-sdk/react/select';
import { Icon } from '../Icon';

export interface UiCheckboxProps {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly label: ReactNode;
  readonly disabled?: boolean;
  readonly testId?: string;
}

/** Accessible checkbox primitive styled for Cotejo forms, backed by `@ui-sdk/react/checkbox`. */
export function UiCheckbox({
  checked,
  onCheckedChange,
  label,
  disabled,
  testId,
}: UiCheckboxProps) {
  const id = useId();
  return (
    <label className="check-row" htmlFor={id}>
      <Checkbox
        id={id}
        className="checkbox"
        checked={checked}
        {...(disabled !== undefined ? { disabled } : {})}
        {...(testId !== undefined ? { 'data-testid': testId } : {})}
        onCheckedChange={(next) => onCheckedChange(next === true)}
      >
        <CheckboxIndicator className="checkbox-indicator">
          <Icon name="check" />
        </CheckboxIndicator>
      </Checkbox>
      <span>{label}</span>
    </label>
  );
}

export interface UiSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
}

export interface UiSelectProps<T extends string = string> {
  readonly value: T | null;
  readonly onValueChange: (next: T) => void;
  readonly options: readonly UiSelectOption<T>[];
  readonly label?: ReactNode;
  readonly ariaLabel?: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly required?: boolean;
  readonly compact?: boolean;
  readonly className?: string;
}

/** Accessible listbox select primitive styled for Cotejo forms, backed by `@ui-sdk/react/select`. */
export function UiSelect<T extends string = string>({
  value,
  onValueChange,
  options,
  label,
  ariaLabel,
  placeholder,
  disabled,
  required,
  compact,
  className,
}: UiSelectProps<T>) {
  const triggerClass = `select ui-select-trigger${compact ? ' select-compact' : ''}${
    className ? ` ${className}` : ''
  }`;
  const inner = (
    <Select<T>
      value={value}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next);
      }}
      {...(placeholder !== undefined ? { placeholder } : {})}
      {...(disabled !== undefined ? { disabled } : {})}
      {...(required !== undefined ? { required } : {})}
    >
      {label && <SelectLabel className="field-label">{label}</SelectLabel>}
      <SelectTrigger
        className={triggerClass}
        {...(!label && ariaLabel !== undefined ? { 'aria-label': ariaLabel } : {})}
      >
        <SelectValue
          className="ui-select-value"
          {...(placeholder !== undefined ? { placeholder } : {})}
        />
        <span className="ui-select-caret" aria-hidden="true">
          ▾
        </span>
      </SelectTrigger>
      <SelectContent
        className="ui-select-content"
        sideOffset={4}
        {...(!label && ariaLabel !== undefined ? { 'aria-label': ariaLabel } : {})}
      >
        {options.map((opt) => (
          <SelectItem key={opt.value} value={opt.value} className="ui-select-item">
            <SelectItemText>{opt.label}</SelectItemText>
            <SelectItemIndicator className="ui-select-check">
              <Icon name="check" />
            </SelectItemIndicator>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return label ? <div className="field">{inner}</div> : inner;
}
