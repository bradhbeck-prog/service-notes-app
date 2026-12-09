export const ihcs = "In-Home and Community Supports";
export const services = [
  { id: "ihcs", service_name: ihcs, active: true },
  { id: "companion", service_name: "Companion", active: true },
];
export const blocks = [
  { service: ihcs, location: "community", startDate: "2026-11-13", startTime: "21:00", endDate: "2026-11-13", endTime: "23:00" },
  { service: "Companion", location: "home", startDate: "2026-11-13", startTime: "23:00", endDate: "2026-11-14", endTime: "07:00" },
  { service: ihcs, location: "home", startDate: "2026-11-14", startTime: "07:00", endDate: "2026-11-14", endTime: "09:00" },
];
