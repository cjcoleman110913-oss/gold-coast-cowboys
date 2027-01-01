document.addEventListener('DOMContentLoaded', function () {
  // Carousel
  var carousel = document.getElementById('home-carousel');
  if (carousel) {
    var track = carousel.querySelector('.carousel-track');
    var slides = carousel.querySelectorAll('.carousel-slide');
    var dotsWrap = carousel.querySelector('.carousel-dots');
    var prevBtn = carousel.querySelector('.carousel-arrow.prev');
    var nextBtn = carousel.querySelector('.carousel-arrow.next');
    var index = 0;
    var timer;

    slides.forEach(function (_, i) {
      var dot = document.createElement('button');
      dot.className = 'carousel-dot' + (i === 0 ? ' active' : '');
      dot.setAttribute('aria-label', 'Go to slide ' + (i + 1));
      dot.addEventListener('click', function () { goTo(i); });
      dotsWrap.appendChild(dot);
    });
    var dots = dotsWrap.querySelectorAll('.carousel-dot');

    function goTo(i) {
      index = (i + slides.length) % slides.length;
      track.style.transform = 'translateX(-' + (index * 100) + '%)';
      dots.forEach(function (d, di) { d.classList.toggle('active', di === index); });
    }
    function next() { goTo(index + 1); }
    function prev() { goTo(index - 1); }

    nextBtn.addEventListener('click', function () { next(); resetTimer(); });
    prevBtn.addEventListener('click', function () { prev(); resetTimer(); });

    function startTimer() { timer = setInterval(next, 4500); }
    function resetTimer() { clearInterval(timer); startTimer(); }
    startTimer();

    carousel.addEventListener('mouseenter', function () { clearInterval(timer); });
    carousel.addEventListener('mouseleave', startTimer);
  }

  // Newsletter form
  var form = document.getElementById('newsletter-form');
  var success = document.getElementById('newsletter-success');
  if (form && success) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var btn = form.querySelector('button'); btn.disabled = true;
      fetch('/api/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: form.querySelector('input[name=name]').value, email: form.querySelector('input[type=email]').value, source: 'footer' }) })
        .then(function (r) { if (!r.ok) return r.json().then(function (d) { throw new Error(d && d.error); }, function () { throw new Error(); }); form.style.display = 'none'; success.style.display = 'block';
          try { localStorage.setItem('gcc-subscribed', '1'); } catch (x) {} })
        .catch(function (err) { btn.disabled = false; alert((err && err.message) || 'Sorry, that didn\u2019t go through. Please check your name and email and try again.'); });
    });
  }
});
  }
});
