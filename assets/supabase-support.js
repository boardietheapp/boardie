(() => {
  const form = document.getElementById('supportForm');
  const confirmBox = document.getElementById('supportConfirmation');
  const submitButton = form.querySelector('button[type="submit"]');

  confirmBox.setAttribute('role', 'status');
  confirmBox.setAttribute('aria-live', 'polite');

  function showMessage(text, isError = false) {
    confirmBox.textContent = text;
    confirmBox.className = isError
      ? 'mt-5 bg-[#0A0A0A] border border-red-500/40 rounded-xl p-4 text-xs text-red-400 leading-relaxed'
      : 'mt-5 bg-[#0A0A0A] border border-[#10B981]/40 rounded-xl p-4 text-xs text-[#34D399] leading-relaxed';
  }

  window.handleSupportSubmit = async function (event) {
    event.preventDefault();
    confirmBox.classList.add('hidden');

    if (!window.boardieSupabase) {
      showMessage('Support messaging is temporarily unavailable. Please try again later.', true);
      return;
    }

    const name = document.getElementById('supportName').value.trim();
    const email = document.getElementById('supportEmail').value.trim().toLowerCase();
    const topic = document.getElementById('supportTopic').value.trim();
    const message = document.getElementById('supportMessage').value.trim();
    const originalButtonText = submitButton.textContent;

    submitButton.disabled = true;
    submitButton.textContent = 'Sending...';

    try {
      const { error } = await window.boardieSupabase
        .from('support_requests')
        .insert({ name, email, topic, message });

      if (error) throw error;

      showMessage(`Thanks, ${name}! Your message has been received. We'll follow up at ${email}.`);
      form.reset();
    } catch (error) {
      console.error('Support request submission failed:', error);
      showMessage('We could not send your message right now. Please try again later.', true);
    } finally {
      submitButton.disabled = false;
      submitButton.textContent = originalButtonText;
    }
  };
})();
