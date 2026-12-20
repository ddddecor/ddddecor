const menuButton = document.querySelector('.menu-toggle');
const navigation = document.querySelector('#primary-navigation');

if (menuButton && navigation) {
  document.documentElement.classList.add('has-js');

  function setMenuOpen(isOpen) {
    menuButton.setAttribute('aria-expanded', String(isOpen));
    menuButton.setAttribute('aria-label', isOpen ? 'Close menu' : 'Open menu');
    navigation.classList.toggle('is-open', isOpen);
  }

  menuButton.addEventListener('click', () => {
    setMenuOpen(menuButton.getAttribute('aria-expanded') !== 'true');
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && menuButton.getAttribute('aria-expanded') === 'true') {
      setMenuOpen(false);
      menuButton.focus();
    }
  });

  // Back/forward can restore the page from the browser's back/forward cache with
  // the menu still open, so always start from the closed state.
  // The clicked nav link also keeps focus, which holds the desktop submenu open
  // via :focus-within, so drop that focus too.
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      setMenuOpen(false);
      if (navigation.contains(document.activeElement)) {
        document.activeElement.blur();
      }
    }
  });
}

// Where on the page a tracked element is: the data-gtm-location of its nearest tagged ancestor (e.g. "fab",
// "footer", "cta_bottom"). Sections are tagged in the HTML, so new links inside them are covered automatically.
// Always pushed, even when missing, so GTM doesn't carry over the previous event's value.
function getClickLocation(element) {
  const location = element && element.closest('[data-gtm-location]');
  if (location) return location.dataset.gtmLocation;
  console.warn('Tracked element has no data-gtm-location ancestor', element);
  return 'unknown';
}

// Push a tracking event to GTM. GTM remembers every key until it is overwritten, so every push resets all of our
// parameters; otherwise e.g. a LINE click after a lightbox view would inherit interaction: 'navigate'.
// Add new parameter names to the reset list here.
function pushGtmEvent(event, params) {
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({
    link_url: undefined,
    interaction: undefined,
    attempted_event: undefined,
    click_location: undefined,
    ...params,
    event,
  });
}

if (document.querySelector('.gallery-link, .project-gallery-link') && typeof GLightbox === 'function') {
  const lightbox = GLightbox({ selector: '.gallery-link, .project-gallery-link' });
  let lightboxOpen = false;

  // GTM event per gallery, matched against the clicked anchor. Galleries not listed here are not tracked.
  // Add new galleries here and to GTM_EVENTS below.
  const GALLERY_GTM_EVENTS = [
    ['[data-gallery="portfolio"]', 'ddd_image_portfolio'],
    ['.project-gallery-link', 'ddd_image_project'],
    ['[data-gallery="curtains-blinds"]', 'ddd_image_products'],
    ['[data-gallery="curtains-blinds-mini"]', 'ddd_image_curtains'],
    ['[data-gallery="blinds-mini"]', 'ddd_image_blinds'],
    ['[data-gallery="blinds-uses"]', 'ddd_image_blinds'],
    ['[data-gallery="curtains-page-blinds"]', 'ddd_image_blinds'],
    ['[data-gallery="wallpaper-mini"]', 'ddd_image_wallpaper'],
    ['[data-gallery="window-film-mini"]', 'ddd_image_film'],
    ['[data-gallery^="furniture-"]', 'ddd_image_furniture'],
  ];

  // Count every image view: the first image on open, then each swipe/arrow/next/prev.
  function trackImageView(anchor, interaction) {
    const match = anchor && GALLERY_GTM_EVENTS.find(([selector]) => anchor.matches(selector));
    if (!match) return;
    const eventName = match[1];

    pushGtmEvent(eventName, {
      link_url: anchor.href || undefined,
      interaction,
      click_location: getClickLocation(anchor),
    });
  }

  // Let the browser Back button close the lightbox instead of leaving the page.
  lightbox.on('open', () => {
    lightboxOpen = true;
    history.pushState({ lightbox: true }, '');
    trackImageView(lightbox.elements[lightbox.index].node, 'open');
  });

  // Fires when navigating to another image, not when the lightbox opens.
  lightbox.on('slide_before_change', ({ current }) => {
    trackImageView(current.trigger, 'navigate');
  });

  lightbox.on('close', () => {
    lightboxOpen = false;
    // Closed via X, Esc or swipe: drop the history entry we added on open.
    if (history.state && history.state.lightbox) {
      history.back();
    }
  });

  window.addEventListener('popstate', () => {
    // Back was pressed: the entry is already gone, so just close.
    if (lightboxOpen) {
      lightbox.close();
    }
  });
}

const portfolioFilters = document.querySelector('.portfolio-filters');

if (portfolioFilters) {
  const filterButtons = [...portfolioFilters.querySelectorAll('.portfolio-filter')];
  const portfolioItems = [...document.querySelectorAll('.portfolio-feed .portfolio-item')];
  const filterRow = portfolioFilters.querySelector('ul');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  // Scroll the filter row horizontally (not the page) so the button is fully visible.
  function revealFilterButton(button, behavior) {
    const gutter = parseFloat(getComputedStyle(filterRow).paddingLeft);
    const rowStart = filterRow.scrollLeft;
    const rowEnd = rowStart + filterRow.clientWidth;
    const buttonRect = button.getBoundingClientRect();
    const buttonStart = buttonRect.left - filterRow.getBoundingClientRect().left + rowStart;
    const buttonEnd = buttonStart + buttonRect.width;
    let target = null;

    if (buttonStart - gutter < rowStart) {
      target = buttonStart - gutter;
    } else if (buttonEnd + gutter > rowEnd) {
      target = buttonEnd + gutter - filterRow.clientWidth;
    }

    if (target !== null) {
      filterRow.scrollTo({ left: target, behavior: reducedMotion.matches ? 'auto' : behavior });
    }
  }

  function applyFilter(category, behavior = 'smooth') {
    filterButtons.forEach((filterButton) => {
      const isActive = filterButton.dataset.category === category;
      filterButton.setAttribute('aria-pressed', String(isActive));

      if (isActive) {
        revealFilterButton(filterButton, behavior);
      }
    });

    portfolioItems.forEach((item) => {
      item.hidden = category !== 'all' && !item.dataset.categories.split(/\s+/).includes(category);
    });
  }

  filterButtons.forEach((button) => {
    button.addEventListener('click', () => applyFilter(button.dataset.category));
  });

  // When the row overflows, widen the gap slightly if needed so the category at the
  // right edge is clearly cut off, hinting that the row scrolls.
  function adjustFilterGap() {
    filterRow.style.removeProperty('--filter-gap');

    if (filterRow.scrollWidth <= filterRow.clientWidth) {
      return;
    }

    const minPeek = 24;
    const rowStyle = getComputedStyle(filterRow);
    const baseGap = parseFloat(rowStyle.columnGap);
    const gutter = parseFloat(rowStyle.paddingLeft);
    const itemWidths = [...filterRow.children].map((item) => item.getBoundingClientRect().width);

    for (let gap = baseGap; gap <= baseGap + 16; gap += 2) {
      let itemStart = gutter;
      const edgeItemPeeks = itemWidths.some((width) => {
        const visible = filterRow.clientWidth - itemStart;
        const crossesEdge = itemStart + width > filterRow.clientWidth;
        itemStart += width + gap;
        return crossesEdge && visible >= minPeek && width - visible >= minPeek;
      });

      if (edgeItemPeeks) {
        filterRow.style.setProperty('--filter-gap', `${gap}px`);
        return;
      }
    }
  }

  function updateFilterFades() {
    const maxScroll = filterRow.scrollWidth - filterRow.clientWidth;
    filterRow.classList.toggle('has-fade-start', filterRow.scrollLeft > 1);
    filterRow.classList.toggle('has-fade-end', filterRow.scrollLeft < maxScroll - 1);
  }

  function layoutFilterRow() {
    adjustFilterGap();
    updateFilterFades();
  }

  filterRow.addEventListener('scroll', updateFilterFades, { passive: true });
  window.addEventListener('resize', layoutFilterRow);
  document.fonts?.ready.then(layoutFilterRow);

  // Show the row before measuring so the preselected button can be scrolled into view.
  portfolioFilters.hidden = false;
  layoutFilterRow();

  // Preselect a filter from a link such as portfolio.html?category=curtains.
  const requestedCategory = new URLSearchParams(window.location.search).get('category');

  if (filterButtons.some((button) => button.dataset.category === requestedCategory)) {
    applyFilter(requestedCategory, 'auto');
  }
}

const contactFab = document.querySelector('.contact-fab');
const contactFabToggle = document.querySelector('.contact-fab-toggle');

if (contactFab && contactFabToggle) {
  function setContactFabOpen(isOpen) {
    contactFab.classList.toggle('is-open', isOpen);
    contactFabToggle.setAttribute('aria-expanded', String(isOpen));
    contactFabToggle.setAttribute('aria-label', isOpen ? 'ปิดช่องทางติดต่อ' : 'ติดต่อเราทาง LINE หรือโทรศัพท์');
  }

  // Nudge only on the first page of a visit. sessionStorage holds UI state only, no tracking data.
  const FAB_NUDGE_KEY = 'ddd_fab_nudged';
  let fabNudged = false;
  try {
    fabNudged = window.sessionStorage.getItem(FAB_NUDGE_KEY) === '1';
    window.sessionStorage.setItem(FAB_NUDGE_KEY, '1');
  } catch (e) { /* storage blocked: nudge on every page, harmless */ }
  if (!fabNudged) {
    contactFab.classList.add('is-nudging');
    contactFabToggle.addEventListener('animationend', () => contactFab.classList.remove('is-nudging'), { once: true });
  }

  contactFabToggle.addEventListener('click', () => {
    const willOpen = !contactFab.classList.contains('is-open');
    setContactFabOpen(willOpen);

    if (willOpen) {
      // Stop the nudge for good; otherwise closing the menu would restart it.
      contactFab.classList.remove('is-nudging');
      pushGtmEvent('ddd_contact_menu_open', { click_location: getClickLocation(contactFabToggle) });
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && contactFab.classList.contains('is-open')) {
      setContactFabOpen(false);
      contactFabToggle.focus();
    }
  });

  document.addEventListener('click', (event) => {
    if (!contactFab.contains(event.target)) {
      setContactFabOpen(false);
    }
  });
}

// Runs callback once the hero image has been painted (or at window load as a fallback), so that images which are
// not needed for the first view never compete with the hero for bandwidth.
function whenHeroPainted(callback) {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    callback();
  };
  const hero = document.querySelector('.home-hero picture img, .overlay-hero-media img, [data-hero-carousel] .hero-slide img');
  const canObservePaint = 'PerformanceObserver' in window
    && (PerformanceObserver.supportedEntryTypes || []).includes('largest-contentful-paint');

  if (!hero) {
    run();
    return;
  }
  if (canObservePaint) {
    // The browser reports the hero as the largest paint once it is on screen.
    new PerformanceObserver((list, observer) => {
      if (list.getEntries().some((entry) => entry.element === hero)) {
        observer.disconnect();
        run();
      }
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  }
  // Safety net, e.g. when the hero is not the largest element on this screen size. On a fast connection the load
  // event can fire before anything has been painted, so wait until the next frame has been drawn (two animation
  // frames). Hidden tabs draw no frames, so there it runs at load directly.
  const runAfterLoad = () => {
    if (document.hidden) run();
    else requestAnimationFrame(() => requestAnimationFrame(run));
  };
  if (document.readyState === 'complete') {
    runAfterLoad();
  } else {
    window.addEventListener('load', runAfterLoad, { once: true });
  }
}

// Pages that start Google Tag Manager late (home, curtains, blinds, products, wallpaper) define window.dddLoadGtm in their <head>.
// Their own load-event fallback is only for when this file fails to load, so main.js takes over here.
if (typeof window.dddLoadGtm === 'function') {
  window.dddGtmManaged = true;
  whenHeroPainted(window.dddLoadGtm);
}

const heroCarousel = document.querySelector('[data-hero-carousel]');

if (heroCarousel) {
  const slides = [...heroCarousel.querySelectorAll('.hero-slide')];
  const slideInterval = 5000;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let current = 0;
  let timer = null;
  let isPaused = false;

  function loadSlide(slide) {
    slide.querySelectorAll('[data-srcset]').forEach((source) => {
      source.srcset = source.dataset.srcset;
      source.removeAttribute('data-srcset');
    });
    slide.querySelectorAll('[data-src]').forEach((image) => {
      image.src = image.dataset.src;
      image.removeAttribute('data-src');
    });
  }

  if (slides.length > 1) {
    function showSlide(index) {
      slides.forEach((slide, i) => {
        slide.classList.remove('is-entering');
        slide.classList.toggle('is-active', i === index);
        slide.classList.toggle('is-previous', i === current);
        slide.setAttribute('aria-hidden', String(i !== index));
      });
      // Restart the incoming slide's fade-in and image motion from the beginning.
      const incomingImage = slides[index].querySelector('img');
      incomingImage.style.animation = 'none';
      void slides[index].offsetWidth;
      incomingImage.style.animation = '';
      slides[index].classList.add('is-entering');
      current = index;
    }

    // Switch only once the target image has loaded, so a slow download never leaves an empty frame.
    let latestRequest = 0;

    function goToSlide(index) {
      if (index === current) return;
      const request = ++latestRequest;
      loadSlide(slides[index]);
      const image = slides[index].querySelector('img');
      const decoded = image.decode ? image.decode().catch(() => {}) : Promise.resolve();
      decoded.then(() => {
        if (request === latestRequest) showSlide(index);
      });
    }

    function stopTimer() {
      clearInterval(timer);
      timer = null;
    }

    function restartTimer() {
      stopTimer();
      if (reducedMotion.matches || isPaused || document.hidden) return;
      timer = setInterval(() => goToSlide((current + 1) % slides.length), slideInterval);
    }

    // Fetch the remaining slides only once the first one is on screen, so it keeps priority.
    whenHeroPainted(() => slides.slice(1).forEach(loadSlide));

    heroCarousel.addEventListener('mouseenter', () => { isPaused = true; stopTimer(); });
    heroCarousel.addEventListener('mouseleave', () => { isPaused = false; restartTimer(); });
    heroCarousel.addEventListener('focusin', () => { isPaused = true; stopTimer(); });
    heroCarousel.addEventListener('focusout', () => { isPaused = false; restartTimer(); });
    document.addEventListener('visibilitychange', restartTimer);
    reducedMotion.addEventListener('change', restartTimer);

    restartTimer();
  }
}

const revealSections = document.querySelectorAll('.feature-section--split:not(.feature-section--no-reveal), .testimonials-layout, .our-projects-list--reveal, .intro-split--reveal, .mini-gallery--reveal');

if (revealSections.length && 'IntersectionObserver' in window) {
  const revealQuery = window.matchMedia('(prefers-reduced-motion: no-preference)');
  const revealObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      entry.target.classList.add('is-revealed');
      revealObserver.unobserve(entry.target);
    });
  }, { threshold: 0.25 });

  function updateReveal() {
    revealSections.forEach((section) => {
      if (revealQuery.matches) {
        section.classList.add('reveal-ready');
        if (!section.classList.contains('is-revealed')) revealObserver.observe(section);
      } else {
        section.classList.remove('reveal-ready');
        revealObserver.unobserve(section);
      }
    });
  }

  revealQuery.addEventListener('change', updateReveal);
  updateReveal();
}

// Allowed GTM event names. Add new names here and create a matching
// Custom Event trigger in GTM. Unlisted names are reported as gtm_unknown_event.
const GTM_EVENTS = new Set([
  'ddd_line_chat',
  'ddd_phone_call',
  'ddd_email_click',
  'ddd_facebook_click',
  'ddd_instagram_click',
  'ddd_tiktok_click',
  'ddd_nav_to_project',
  'ddd_project_details',
  'ddd_nav_to_curtains',
  'ddd_nav_to_blinds',
  'ddd_nav_to_wallpaper',
  'ddd_nav_to_film',
  'ddd_image_portfolio',
  'ddd_image_project',
  'ddd_image_products',
  'ddd_image_curtains',
  'ddd_image_blinds',
  'ddd_image_wallpaper',
  'ddd_image_film',
  'ddd_image_furniture',
  // 'ddd_contact_menu_open' is pushed directly by the contact FAB toggle, not via data-gtm-event.
  // 'ddd_consent_accept' / 'ddd_consent_reject' are pushed by the consent banner in js/lead-track.js.
  // 'ddd_image_*' events are pushed by the lightbox (GALLERY_GTM_EVENTS) on open and navigation.
]);

document.addEventListener('click', (event) => {
  const tracked = event.target.closest('[data-gtm-event]');
  if (!tracked) return;

  const eventName = tracked.dataset.gtmEvent;
  const isKnown = GTM_EVENTS.has(eventName);

  if (!isKnown) {
    console.warn(`Unknown data-gtm-event "${eventName}"`, tracked);
  }

  pushGtmEvent(isKnown ? eventName : 'gtm_unknown_event', {
    attempted_event: isKnown ? undefined : eventName,
    link_url: tracked.href || undefined,
    click_location: getClickLocation(tracked),
  });
});

// Position dots under the mobile "Our projects" carousel. Hidden on desktop, where the cards form a grid.
document.querySelectorAll('.our-projects-list').forEach((list) => {
  const items = Array.from(list.querySelectorAll('.our-projects-item'));
  if (items.length < 2 || list.classList.contains('our-projects-list--overlay')) return; // stacked layout needs no dots

  const dotsList = document.createElement('div');
  dotsList.className = 'our-projects-dots';
  dotsList.setAttribute('role', 'group');
  dotsList.setAttribute('aria-label', 'Projects');

  const dots = items.map((item, index) => {
    const dot = document.createElement('button');
    dot.className = 'our-projects-dot';
    dot.type = 'button';
    dot.setAttribute('aria-label', `Show project ${index + 1} of ${items.length}`);
    dot.addEventListener('click', () => {
      list.scrollTo({ left: item.offsetLeft - items[0].offsetLeft, behavior: 'smooth' });
    });
    dotsList.append(dot);
    return dot;
  });

  list.after(dotsList);

  function updateDots() {
    const atEnd = list.scrollLeft + list.clientWidth >= list.scrollWidth - 2;
    let active = items.length - 1;
    if (!atEnd) {
      active = items.findIndex((item) => item.offsetLeft - items[0].offsetLeft >= list.scrollLeft - 2);
    }
    dots.forEach((dot, i) => dot.setAttribute('aria-current', String(i === active)));
  }

  list.addEventListener('scroll', updateDots, { passive: true });
  window.addEventListener('resize', updateDots);
  updateDots();
});

// Images near the top of the page that would otherwise compete with the hero photo for bandwidth (they are lazy,
// but close enough to the viewport that the browser fetches them immediately). Their src is in data-defer-src and is
// set only once the hero has been painted, so the hero gets the connection to itself. Most keep loading="lazy".
// The mobile image reveal (.image-reveal-img) must not be lazy: it is position: fixed inside a clipped window, so the
// browser treats it as out of view until the window reaches the screen, and it would still be loading when it appears.
const deferredImages = document.querySelectorAll('img[data-defer-src]');

if (deferredImages.length) {
  whenHeroPainted(() => {
    deferredImages.forEach((image) => {
      // Not rendered right now (e.g. the mobile-only image reveal on desktop): fetch it only if it is ever shown.
      if (!image.getClientRects().length) image.loading = 'lazy';
      if (image.dataset.deferSrcset) {
        image.srcset = image.dataset.deferSrcset;
        image.removeAttribute('data-defer-srcset');
      }
      image.src = image.dataset.deferSrc;
      image.removeAttribute('data-defer-src');
    });
  });
}
