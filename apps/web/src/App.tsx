import Seeker from './routes/Seeker';
import Staff from './routes/Staff';

export default function App() {
  const path = window.location.pathname;
  const staffMatch = path.match(/^\/staff\/([^/]+)\/?$/);
  if (staffMatch?.[1]) {
    return <Staff shelterId={decodeURIComponent(staffMatch[1])} />;
  }
  return <Seeker />;
}
