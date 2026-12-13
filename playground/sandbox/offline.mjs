import {createRequire} from 'node:module';

const chromium=()=>createRequire(import.meta.url)(process.env.NN_TEST_PLAYWRIGHT || 'playwright').chromium;
export const launchFixture=()=>chromium().launchServer({host:'127.0.0.1',channel:'chrome',headless:true});

export async function offlinePage(viewport,endpoint) {
  const browser=endpoint ? await chromium().connect(endpoint) : await chromium().launch({channel:'chrome',headless:true});
  try {
    const page=await browser.newPage({offline:true,serviceWorkers:'block',acceptDownloads:false,viewport});
    await page.route('**/*', route => {
      const url=route.request().url();
      return endpoint && url===process.env.NN_FIXTURE_URL
        ? route.continue() : route.abort();
    });
    return {page,finish:()=>browser.close()};
  } catch (e) {
    await browser.close();
    throw e;
  }
}
