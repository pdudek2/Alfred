import { ArrowLeft } from "lucide-react";
import type { ReactNode, Ref } from "react";
import "./page-header.css";

type PageHeaderProps = {
  children: ReactNode;
  headingRef: Ref<HTMLHeadingElement>;
  onLeave: () => void;
  sidebarControls?: ReactNode;
  title: string;
};

/** The one header of a page that replaces the workspace. It is also the window's drag handle. */
export function PageHeader({ children, headingRef, onLeave, sidebarControls, title }: PageHeaderProps) {
  return (
    <header className="page-header">
      {sidebarControls}
      <button type="button" className="page-back" onClick={onLeave} aria-label={"Close " + title} title="Back to workspace">
        <ArrowLeft size={17} aria-hidden="true" />
      </button>
      <h1 ref={headingRef} tabIndex={-1}>{title}</h1>
      {children}
    </header>
  );
}
