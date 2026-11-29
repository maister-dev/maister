import type { PageHeaderRecipeProps } from "@/components/ui/primitives";
import type { ReactElement, ReactNode } from "react";

import { pageHeaderRecipe } from "@/components/ui/primitives";

export interface PageHeaderProps extends PageHeaderRecipeProps {
  title: ReactNode;
  eyebrow?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  below?: ReactNode;
  className?: string;
  testId?: string;
}

export function PageHeader({
  actions,
  below,
  className,
  eyebrow,
  size = "md",
  subtitle,
  testId,
  title,
}: PageHeaderProps): ReactElement {
  const slots = pageHeaderRecipe({ size });

  return (
    <header className={slots.root({ className })} data-testid={testId}>
      <div className={slots.row()}>
        <div className={slots.headingGroup()}>
          {eyebrow ? <div className={slots.eyebrow()}>{eyebrow}</div> : null}
          <h1 className={slots.title()}>{title}</h1>
          {subtitle ? <p className={slots.subtitle()}>{subtitle}</p> : null}
        </div>
        {actions ? <div className={slots.actions()}>{actions}</div> : null}
      </div>
      {below ? <div className={slots.below()}>{below}</div> : null}
    </header>
  );
}
