"use client";

import {CommerceInterceptorView} from "../widgets/commerce-interceptor-view";
import {IpsConsoleView} from "../widgets/ips-console-view";

const IS_WWW = process.env.NEXT_PUBLIC_WWW === "1";

export interface InterceptorSlotProps {
  embedded?: boolean;
}

export function InterceptorSlot({embedded = false}: InterceptorSlotProps) {
  if (IS_WWW || embedded) {
    return <CommerceInterceptorView embedded={embedded} />;
  }

  return <IpsConsoleView />;
}
