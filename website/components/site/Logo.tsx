import { SITE_ICON } from "@/lib/site";
import s from "./Logo.module.css";

export function Logo({ size = 24 }: { size?: number }) {
  return <img src={SITE_ICON} width={size} height={size} alt="" className={s.logo} />;
}
