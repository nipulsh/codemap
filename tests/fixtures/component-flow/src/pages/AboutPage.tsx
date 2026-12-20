import { useRouter } from 'next/navigation';
import { Button } from 'some-ui';
import { Banner } from '../components/Banner';
import { Logger } from '../services/Logger';
import { getBranding } from '../services/branding';

export function AboutPage() {
  const router = useRouter();
  const log = new Logger('about');
  const branding = getBranding();
  const items = [1, 2].map((x) => x * 2);
  return (
    <div>
      <Banner title={branding.title} />
      <Button onClick={() => router.push('/')}>Home</Button>
      <Button>Again</Button>
      <section>
        {items.length}
        {log.name}
      </section>
    </div>
  );
}
