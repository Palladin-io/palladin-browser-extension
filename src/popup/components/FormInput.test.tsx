// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { FormInput } from "./FormInput";

it("lets the user reveal and hide the master password", async () => {
  const user = userEvent.setup();
  render(<FormInput label="Master password" type="password" defaultValue="secret" />);
  const input = screen.getByLabelText("Master password");
  expect(input).toHaveAttribute("type", "password");

  await user.click(screen.getByRole("button", { name: "Show Master password" }));
  expect(input).toHaveAttribute("type", "text");
  // A revealed master password must not reach cloud spell-check services.
  expect(input).toHaveAttribute("spellcheck", "false");
  expect(input).toHaveAttribute("autocorrect", "off");
  expect(input).toHaveAttribute("autocapitalize", "off");

  await user.click(screen.getByRole("button", { name: "Hide Master password" }));
  expect(input).toHaveAttribute("type", "password");
});

it("adds no reveal control to other fields", () => {
  render(<FormInput label="Email" type="email" />);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});
