for (const note of document.querySelectorAll('.footnotes li')) {
    const [back, ...duplicates] = note.querySelectorAll('.footnote-backref');
    if (!back) continue;

    for (const link of duplicates) {
        const space = link.previousSibling;
        if (space?.textContent === '\u00a0') space.remove();
        link.remove();
    }
    back.classList.add('citation-return');
    back.setAttribute('aria-label', '返回正文引用处');
    back.title = '返回正文引用处';

    const title = note.querySelector('a').textContent;
    for (const ref of document.querySelectorAll(`.footnote-ref[href="#${note.id}"]`)) {
        ref.title = title;
        ref.setAttribute('aria-label', `参考资料 ${ref.textContent}，${title}`);
        ref.addEventListener('click', () => {
            back.setAttribute('href', '#' + ref.parentElement.id);
        });
    }
}
