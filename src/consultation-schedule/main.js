// 상담용 시간표 entry. Reuses the operator's logged-in admin Supabase session on this device; every
// read and write is re-authorized by the admin-only RPCs. No login form, admin menu or student list.
import '../portal/consultation-schedule-page.css';
import { supabase } from '../portal/client.js';
import { bindConsultationSchedulePage } from '../portal/consultation-schedule-page.js';

bindConsultationSchedulePage(document, { client: supabase, window });
