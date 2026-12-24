"use client";

import Box from "@mui/material/Box";
import Link from "@mui/material/Link";
import { useCallback, useRef } from "react";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useLegalSectionScroll } from "./useLegalSectionScroll";

export interface LegalSection {
  id: string;
  label: string;
}

interface Props {
  sections: LegalSection[];
  children: React.ReactNode;
}

export function LegalPageShell({ sections, children }: Props) {
  const contentRef = useRef<HTMLDivElement>(null);
  const { activeId, scrollToSection } = useLegalSectionScroll(contentRef, sections);

  const handleClick = useCallback(
    (id: string) => (e: React.MouseEvent) => {
      e.preventDefault();
      scrollToSection(id);
    },
    [scrollToSection],
  );

  return (
    <Box sx={{ display: "flex", flex: 1, overflow: "hidden" }}>
      {/* Sidebar */}
      <Box
        component="nav"
        sx={{
          width: 260,
          flexShrink: 0,
          overflowY: "auto",
          py: 2,
          pl: 3,
          pr: 1,
          borderRight: 1,
          borderColor: "divider",
          display: { xs: "none", md: "block" },
        }}
      >
        {sections.map((s) => (
          <Link
            key={s.id}
            href={`#${s.id}`}
            onClick={handleClick(s.id)}
            sx={{
              display: "block",
              py: 0.6,
              px: 1,
              typography: "body2",
              color: activeId === s.id ? "primary.main" : "text.primary",
              fontWeight: activeId === s.id ? 600 : 400,
              textDecoration: "none",
              borderRadius: RADIUS.field,
              "&:hover": { bgcolor: "action.hover" },
            }}
          >
            {s.label}
          </Link>
        ))}
      </Box>

      {/* Content */}
      <Box
        component="main"
        ref={contentRef}
        sx={{
          flex: 1,
          overflowY: "auto",
          px: { xs: 2, sm: 4, md: 6 },
          py: 4,
        }}
      >
        <Box
          sx={{
            maxWidth: 820,
            // The legal copy writes plain lists, and the base reset in
            // globals.css strips list markers from every list.
            "& ul:not([class])": { listStyle: "disc", pl: 3, my: 1 },
            "& ul:not([class]) ul:not([class])": { listStyle: "circle", my: 0 },
          }}
        >
          {children}
        </Box>
      </Box>
    </Box>
  );
}
