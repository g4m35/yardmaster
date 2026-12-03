import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@/components/arc/foundation.css';
import '@/styles/fonts.css';
import '@/styles/app.css';

// The toolchain alone: the screens arrive in the next commits.
createRoot(document.getElementById('root')!).render(<StrictMode><main><h1>Yardmaster</h1></main></StrictMode>);
